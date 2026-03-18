import { GitHubReviewClient } from "@revio/github-adapter";
import { createMergerModel, createReviewerModel } from "@revio/llm-adapter";
import { FileBackedReviewJobQueue } from "@revio/persistence";
import { type FileRiskAssessment, type ReviewFinding, type ReviewRequest } from "@revio/review-domain";
import { planReviewRun } from "@revio/review-engine";
import { createLogger, loadWorkerConfig, mapWithConcurrency, sleep } from "@revio/shared";

const config = loadWorkerConfig(process.env);
const logger = createLogger({ service: "worker", workerId: config.workerId });
const queue = new FileBackedReviewJobQueue(config.queueFilePath, logger);
const githubClient = new GitHubReviewClient(logger);
const reviewer = createReviewerModel(config.reviewModel, logger);
const merger = createMergerModel(logger);

process.on("SIGTERM", async () => {
  logger.info("worker received sigterm");
  process.exit(0);
});

process.on("unhandledRejection", (error) => {
  logger.error("unhandled rejection", {
    error: error instanceof Error ? error.message : String(error)
  });
});

process.on("uncaughtException", (error) => {
  logger.error("uncaught exception", {
    error: error.message,
    stack: error.stack
  });
});

async function processNextJob(): Promise<boolean> {
  const claimed = await queue.claimNext(config.workerId);
  if (!claimed) {
    return false;
  }

  logger.info("claimed review job", {
    jobId: claimed.id,
    key: claimed.key,
    prNumber: claimed.payload.prNumber
  });

  try {
    const request = await githubClient.fetchReviewRequest(claimed.payload);
    const plan = planReviewRun(request, {
      maxInlineComments: claimed.payload.maxInlineComments ?? config.defaultMaxInlineComments
    });

    const shardFindings = (
      await mapWithConcurrency(plan.shards, config.maxParallelShards, async (shard) => {
        return reviewer.reviewShard({
          request,
          plan,
          shard
        });
      })
    ).flat();

    const finalReview = await merger.merge({
      request,
      plan,
      findings: shardFindings,
      maxInlineComments: claimed.payload.maxInlineComments ?? config.defaultMaxInlineComments
    });

    if (config.publishMode === "github") {
      await githubClient.publishReview(claimed.payload, finalReview);
    } else {
      logPreview(request, plan.scoredFiles, shardFindings, finalReview.body);
    }

    await queue.complete(claimed.id, {
      mode: plan.mode,
      inlineComments: finalReview.inlineFindings.length,
      summaryFindings: finalReview.summaryFindings.length,
      shardCount: plan.shards.length
    });

    logger.info("completed review job", {
      jobId: claimed.id,
      mode: plan.mode,
      inlineComments: finalReview.inlineFindings.length,
      summaryFindings: finalReview.summaryFindings.length
    });

    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await queue.fail(claimed.id, message);
    logger.error("review job failed", {
      jobId: claimed.id,
      error: message
    });
    return true;
  }
}

function logPreview(
  request: ReviewRequest,
  scoredFiles: FileRiskAssessment[],
  findings: ReviewFinding[],
  reviewBody: string
): void {
  logger.info("review preview", {
    repo: `${request.owner}/${request.repo}`,
    prNumber: request.prNumber,
    highRiskFiles: scoredFiles.filter((item) => item.risk === "high" || item.risk === "critical").map((item) => item.path),
    findingCount: findings.length
  });
  logger.info("review body preview", {
    reviewBody
  });
}

async function main(): Promise<void> {
  logger.info("worker started", {
    queueFilePath: config.queueFilePath,
    publishMode: config.publishMode,
    maxParallelShards: config.maxParallelShards
  });

  if (config.runOnce) {
    await processNextJob();
    return;
  }

  while (true) {
    const processed = await processNextJob();
    if (!processed) {
      await sleep(config.pollIntervalMs);
    }
  }
}

await main();
