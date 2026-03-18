import {
  findDiffPosition,
  type FinalReview,
  type ReviewFinding,
  type ReviewPlan,
  type ReviewRequest,
  type ReviewShard
} from "@revio/review-domain";
import { mergeReviewFindings } from "@revio/review-engine";
import { type Logger } from "@revio/shared";

export interface ReviewerModel {
  reviewShard(input: {
    request: ReviewRequest;
    plan: ReviewPlan;
    shard: ReviewShard;
  }): Promise<ReviewFinding[]>;
}

export interface MergerModel {
  merge(input: {
    request: ReviewRequest;
    plan: ReviewPlan;
    findings: ReviewFinding[];
    maxInlineComments: number;
  }): Promise<FinalReview>;
}

class HeuristicReviewerModel implements ReviewerModel {
  constructor(private readonly logger: Logger) {}

  async reviewShard(input: {
    request: ReviewRequest;
    plan: ReviewPlan;
    shard: ReviewShard;
  }): Promise<ReviewFinding[]> {
    const fileByPath = new Map(input.request.files.map((file) => [file.path, file]));

    return input.shard.filePaths.flatMap((path) => {
      const score = input.plan.scoredFiles.find((item) => item.path === path);
      const file = fileByPath.get(path);
      if (!score || !file) {
        return [];
      }

      if (score.risk === "low") {
        return [];
      }

      const patterns = score.reasons.map((reason) => new RegExp(reason.split(" ")[0], "i"));
      const diffPosition = findDiffPosition(file, patterns);

      return [
        {
          id: `${path}:${score.risk}:${score.score}`,
          title: titleForFinding(score.reasons[0]),
          body: `Potential review hotspot: ${score.reasons.join("; ")}. Please verify that the new behavior has regression coverage and that external contracts remain backward compatible.`,
          filePath: path,
          severity: score.risk,
          confidence: confidenceFromRisk(score.risk),
          category: score.reasons[0],
          diffPosition
        }
      ];
    });
  }
}

class DefaultMergerModel implements MergerModel {
  constructor(private readonly logger: Logger) {}

  async merge(input: {
    request: ReviewRequest;
    plan: ReviewPlan;
    findings: ReviewFinding[];
    maxInlineComments: number;
  }): Promise<FinalReview> {
    this.logger.info("merging review findings", {
      repo: `${input.request.owner}/${input.request.repo}`,
      prNumber: input.request.prNumber,
      findings: input.findings.length,
      mode: input.plan.mode
    });

    return mergeReviewFindings(input.findings, input.plan.mode, input.maxInlineComments);
  }
}

export function createReviewerModel(modelName: string, logger: Logger): ReviewerModel {
  logger.info("using reviewer model", {
    modelName
  });

  return new HeuristicReviewerModel(logger.child({ component: "reviewer" }));
}

export function createMergerModel(logger: Logger): MergerModel {
  return new DefaultMergerModel(logger.child({ component: "merger" }));
}

function titleForFinding(reason: string): string {
  if (reason.includes("test")) {
    return "Test coverage change needs review";
  }
  if (reason.includes("configuration")) {
    return "Configuration change may affect runtime behavior";
  }
  if (reason.includes("authentication") || reason.includes("permission")) {
    return "Permission-sensitive logic changed";
  }
  if (reason.includes("public interface")) {
    return "Public contract changed";
  }
  return "Behavioral change should be verified";
}

function confidenceFromRisk(risk: ReviewFinding["severity"]): number {
  switch (risk) {
    case "critical":
      return 0.92;
    case "high":
      return 0.81;
    case "medium":
      return 0.68;
    case "low":
      return 0.55;
  }
}
