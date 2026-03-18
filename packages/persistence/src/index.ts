import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { type GitHubReviewJobPayload } from "@revio/review-domain";
import { type Logger } from "@revio/shared";

export interface StoredReviewJob {
  id: string;
  key: string;
  status: "pending" | "processing" | "completed" | "failed";
  attempts: number;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  payload: GitHubReviewJobPayload;
  result?: Record<string, unknown>;
  lastError?: string;
}

interface QueueState {
  jobs: StoredReviewJob[];
}

export class FileBackedReviewJobQueue {
  constructor(
    private readonly filePath: string,
    private readonly logger: Logger
  ) {}

  async enqueue(payload: GitHubReviewJobPayload, key: string): Promise<{ job: StoredReviewJob; deduped: boolean }> {
    const state = await this.readState();
    const existing = state.jobs.find((job) => job.key === key && job.status !== "failed");
    if (existing) {
      return { job: existing, deduped: true };
    }

    const timestamp = new Date().toISOString();
    const job: StoredReviewJob = {
      id: randomUUID(),
      key,
      status: "pending",
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      payload
    };

    state.jobs.push(job);
    await this.writeState(state);

    return { job, deduped: false };
  }

  async claimNext(workerId: string): Promise<StoredReviewJob | null> {
    const state = await this.readState();
    const job = state.jobs.find((item) => item.status === "pending");

    if (!job) {
      return null;
    }

    job.status = "processing";
    job.workerId = workerId;
    job.attempts += 1;
    job.updatedAt = new Date().toISOString();
    await this.writeState(state);
    return job;
  }

  async complete(jobId: string, result: Record<string, unknown>): Promise<void> {
    const state = await this.readState();
    const job = state.jobs.find((item) => item.id === jobId);
    if (!job) {
      return;
    }

    job.status = "completed";
    job.result = result;
    job.updatedAt = new Date().toISOString();
    await this.writeState(state);
  }

  async fail(jobId: string, lastError: string): Promise<void> {
    const state = await this.readState();
    const job = state.jobs.find((item) => item.id === jobId);
    if (!job) {
      return;
    }

    job.status = "failed";
    job.lastError = lastError;
    job.updatedAt = new Date().toISOString();
    await this.writeState(state);
  }

  async list(): Promise<StoredReviewJob[]> {
    const state = await this.readState();
    return state.jobs;
  }

  private async readState(): Promise<QueueState> {
    await mkdir(dirname(this.filePath), { recursive: true });

    try {
      const contents = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(contents) as QueueState;
      return {
        jobs: parsed.jobs ?? []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          jobs: []
        };
      }

      this.logger.error("failed to read queue file", {
        filePath: this.filePath,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  private async writeState(state: QueueState): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }
}
