import { randomUUID } from "node:crypto";

export interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

type PublishMode = "github" | "log";

export interface ApiConfig {
  host: string;
  port: number;
  serviceToken: string;
  queueFilePath: string;
}

export interface WorkerConfig {
  workerId: string;
  queueFilePath: string;
  pollIntervalMs: number;
  maxParallelShards: number;
  defaultMaxInlineComments: number;
  publishMode: PublishMode;
  reviewModel: string;
  runOnce: boolean;
}

class JsonLogger implements Logger {
  constructor(private readonly bindings: Record<string, unknown>) {}

  child(bindings: Record<string, unknown>): Logger {
    return new JsonLogger({
      ...this.bindings,
      ...bindings
    });
  }

  debug(message: string, fields: Record<string, unknown> = {}): void {
    this.log("debug", message, fields);
  }

  info(message: string, fields: Record<string, unknown> = {}): void {
    this.log("info", message, fields);
  }

  warn(message: string, fields: Record<string, unknown> = {}): void {
    this.log("warn", message, fields);
  }

  error(message: string, fields: Record<string, unknown> = {}): void {
    this.log("error", message, fields);
  }

  private log(level: string, message: string, fields: Record<string, unknown>): void {
    const payload = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...this.bindings,
      ...fields
    };
    console.log(JSON.stringify(payload));
  }
}

export function createLogger(bindings: Record<string, unknown> = {}): Logger {
  return new JsonLogger({
    requestId: randomUUID(),
    ...bindings
  });
}

export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  return {
    host: env.API_HOST ?? "0.0.0.0",
    port: readPositiveInteger(env.API_PORT, 3000),
    serviceToken: readRequiredString(env.SERVICE_TOKEN, "SERVICE_TOKEN"),
    queueFilePath: env.QUEUE_FILE_PATH ?? ".data/review-jobs.json"
  };
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const publishMode = (env.PUBLISH_MODE ?? "log") as PublishMode;
  if (publishMode !== "github" && publishMode !== "log") {
    throw new Error("PUBLISH_MODE must be either 'github' or 'log'");
  }

  return {
    workerId: env.WORKER_ID ?? "worker-1",
    queueFilePath: env.QUEUE_FILE_PATH ?? ".data/review-jobs.json",
    pollIntervalMs: readPositiveInteger(env.POLL_INTERVAL_MS, 5000),
    maxParallelShards: readPositiveInteger(env.MAX_PARALLEL_SHARDS, 4),
    defaultMaxInlineComments: readPositiveInteger(env.DEFAULT_MAX_INLINE_COMMENTS, 15),
    publishMode,
    reviewModel: env.REVIEW_MODEL ?? "heuristic",
    runOnce: (env.RUN_ONCE ?? "false") === "true"
  };
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const concurrency = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

function readRequiredString(value: string | undefined, fieldName: string): string {
  if (!value) {
    throw new Error(`${fieldName} is required`);
  }
  return value;
}

function readPositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer, received '${value}'`);
  }

  return parsed;
}

