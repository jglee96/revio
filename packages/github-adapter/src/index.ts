import {
  type FinalReview,
  type GitHubReviewJobPayload,
  type PullRequestFile,
  type ReviewRequest
} from "@revio/review-domain";
import { type Logger } from "@revio/shared";

interface GitHubPullRequestResponse {
  number: number;
  head: { sha: string };
  base: { sha: string };
}

interface GitHubPullRequestFileResponse {
  filename: string;
  previous_filename?: string;
  status: PullRequestFile["status"];
  additions: number;
  deletions: number;
  patch?: string;
  sha?: string;
}

interface CreateReviewCommentPayload {
  path: string;
  position: number;
  body: string;
}

export class GitHubReviewClient {
  constructor(private readonly logger: Logger) {}

  async fetchReviewRequest(job: GitHubReviewJobPayload): Promise<ReviewRequest> {
    const pull = await this.fetchJson<GitHubPullRequestResponse>(
      job,
      `/repos/${job.owner}/${job.repo}/pulls/${job.prNumber}`
    );

    const files = await this.fetchPullRequestFiles(job);

    return {
      ...job,
      headSha: pull.head.sha,
      baseSha: pull.base.sha,
      files
    };
  }

  async publishReview(job: GitHubReviewJobPayload, review: FinalReview): Promise<void> {
    const comments = review.inlineFindings
      .filter((finding) => finding.diffPosition)
      .map<CreateReviewCommentPayload>((finding) => ({
        path: finding.filePath,
        position: finding.diffPosition!,
        body: finding.body
      }));

    if (comments.length > 0) {
      await this.fetchJson(
        job,
        `/repos/${job.owner}/${job.repo}/pulls/${job.prNumber}/reviews`,
        {
          method: "POST",
          body: JSON.stringify({
            event: "COMMENT",
            body: review.body,
            comments
          })
        }
      );
      return;
    }

    await this.fetchJson(job, `/repos/${job.owner}/${job.repo}/issues/${job.prNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({
        body: review.body
      })
    });
  }

  async fetchPullRequestFiles(job: GitHubReviewJobPayload): Promise<PullRequestFile[]> {
    const files: PullRequestFile[] = [];

    for (let page = 1; page <= 30; page += 1) {
      const response = await this.fetchJson<GitHubPullRequestFileResponse[]>(
        job,
        `/repos/${job.owner}/${job.repo}/pulls/${job.prNumber}/files?per_page=100&page=${page}`
      );

      if (response.length === 0) {
        break;
      }

      files.push(
        ...response.map((file) => ({
          path: file.filename,
          previousPath: file.previous_filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          patch: file.patch,
          blobSha: file.sha
        }))
      );

      if (response.length < 100) {
        break;
      }
    }

    if (files.length >= 3000) {
      this.logger.warn("github files api cap reached", {
        prNumber: job.prNumber,
        repo: `${job.owner}/${job.repo}`
      });
    }

    return files;
  }

  async fetchJson<T>(job: GitHubReviewJobPayload, path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${job.githubToken}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        ...(init.headers ?? {})
      }
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`GitHub API request failed (${response.status}): ${errorText}`);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }
}

export function isManualReviewCommand(commentBody: string, botHandle: string): "review" | "recheck" | null {
  const normalized = commentBody.toLowerCase();
  if (normalized.includes(`@${botHandle.toLowerCase()} recheck`)) {
    return "recheck";
  }
  if (normalized.includes(`@${botHandle.toLowerCase()} review`)) {
    return "review";
  }
  return null;
}
