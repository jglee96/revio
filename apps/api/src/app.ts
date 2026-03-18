import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { buildJobKey, type GitHubReviewJobPayload } from "@revio/review-domain";
import { FileBackedReviewJobQueue } from "@revio/persistence";
import { createLogger, type ApiConfig, type Logger } from "@revio/shared";

type AuthorizedRequest = FastifyRequest<{
  Body: GitHubReviewJobPayload;
}>;

function isAuthorized(request: FastifyRequest, serviceToken: string): boolean {
  const header = request.headers.authorization;
  return header === `Bearer ${serviceToken}`;
}

export function createApp(config: ApiConfig): FastifyInstance {
  const logger = createLogger({ service: "api" });
  const queue = new FileBackedReviewJobQueue(config.queueFilePath, logger);
  const app = Fastify({
    logger: false
  });

  app.get("/healthz", async () => ({
    ok: true,
    queueFilePath: config.queueFilePath
  }));

  app.post("/api/github-events", async (request: AuthorizedRequest, reply: FastifyReply) => {
    if (!isAuthorized(request, config.serviceToken)) {
      reply.code(401);
      return { error: "unauthorized" };
    }

    const payload = request.body;
    const validationError = validateGitHubPayload(payload);
    if (validationError) {
      reply.code(400);
      return { error: validationError };
    }

    const result = await queue.enqueue(payload, buildJobKey(payload));

    logger.info("queued github review job", {
      jobId: result.job.id,
      deduped: result.deduped,
      prNumber: payload.prNumber,
      repo: `${payload.owner}/${payload.repo}`,
      trigger: payload.trigger
    });

    reply.code(result.deduped ? 200 : 202);
    return {
      accepted: true,
      deduped: result.deduped,
      jobId: result.job.id
    };
  });

  app.post("/api/review-jobs", async (request: AuthorizedRequest, reply: FastifyReply) => {
    if (!isAuthorized(request, config.serviceToken)) {
      reply.code(401);
      return { error: "unauthorized" };
    }

    const payload = request.body;
    const validationError = validateGitHubPayload(payload);
    if (validationError) {
      reply.code(400);
      return { error: validationError };
    }

    const result = await queue.enqueue(payload, buildJobKey(payload));
    reply.code(result.deduped ? 200 : 202);
    return {
      accepted: true,
      deduped: result.deduped,
      jobId: result.job.id
    };
  });

  app.setErrorHandler((error, _request, reply) => {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : undefined;
    logger.error("api request failed", {
      message: errorMessage,
      stack: errorStack
    });
    reply.code(500).send({
      error: "internal_server_error"
    });
  });

  return app;
}

function validateGitHubPayload(payload: Partial<GitHubReviewJobPayload>): string | null {
  const requiredStringFields = [
    "owner",
    "repo",
    "headSha",
    "baseSha",
    "githubToken",
    "trigger"
  ] as const;

  for (const field of requiredStringFields) {
    if (!payload[field] || typeof payload[field] !== "string") {
      return `missing field: ${field}`;
    }
  }

  if (!payload.prNumber || typeof payload.prNumber !== "number") {
    return "missing field: prNumber";
  }

  return null;
}

export async function closeApp(app: FastifyInstance, logger: Logger): Promise<void> {
  await app.close();
  logger.info("api stopped");
}
