export type ReviewTrigger = "auto" | "mention" | "recheck";
export type ReviewMode = "full" | "targeted" | "summary";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type FileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";

export interface PullRequestFile {
  path: string;
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  patch?: string;
  blobSha?: string;
}

export interface GitHubReviewJobPayload {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  githubToken: string;
  trigger: ReviewTrigger;
  requestedBy?: string;
  mentionCommand?: string;
  maxInlineComments?: number;
}

export interface ReviewRequest extends GitHubReviewJobPayload {
  files: PullRequestFile[];
}

export interface FileRiskAssessment {
  path: string;
  risk: RiskLevel;
  score: number;
  reasons: string[];
  diffLines: number;
  estimatedTokens: number;
}

export interface ReviewGroup {
  id: string;
  filePaths: string[];
  reasons: string[];
  maxRisk: RiskLevel;
  diffLines: number;
  estimatedTokens: number;
  linkedGroupIds: string[];
}

export interface ReviewShard {
  id: string;
  groupIds: string[];
  filePaths: string[];
  reasons: string[];
  diffLines: number;
  estimatedTokens: number;
  summaryOnly: boolean;
}

export interface ReviewPlan {
  mode: ReviewMode;
  scoredFiles: FileRiskAssessment[];
  groups: ReviewGroup[];
  shards: ReviewShard[];
  skippedFiles: string[];
  totalFiles: number;
  totalDiffLines: number;
  notes: string[];
}

export interface ReviewFinding {
  id: string;
  title: string;
  body: string;
  filePath: string;
  severity: RiskLevel;
  confidence: number;
  category: string;
  diffPosition?: number;
}

export interface FinalReview {
  body: string;
  inlineFindings: ReviewFinding[];
  summaryFindings: ReviewFinding[];
}

export interface ReviewLimits {
  smallPrMaxFiles: number;
  smallPrMaxDiffLines: number;
  largePrMaxFiles: number;
  largePrMaxDiffLines: number;
  maxShardFiles: number;
  maxShardDiffLines: number;
  maxShardTokens: number;
  maxInlineComments: number;
}

export const DEFAULT_REVIEW_LIMITS: ReviewLimits = {
  smallPrMaxFiles: 80,
  smallPrMaxDiffLines: 8000,
  largePrMaxFiles: 300,
  largePrMaxDiffLines: 30000,
  maxShardFiles: 20,
  maxShardDiffLines: 6000,
  maxShardTokens: 25000,
  maxInlineComments: 15
};

const GENERATED_PATH_PATTERNS = [
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)coverage\//,
  /(^|\/)vendor\//,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
  /\.min\./,
  /package-lock\.json$/,
  /pnpm-lock\.yaml$/,
  /yarn\.lock$/,
  /\.svg$/,
  /\.png$/,
  /\.jpg$/,
  /\.jpeg$/,
  /\.gif$/,
  /\.ico$/,
  /\.map$/
];

const HIGH_RISK_PATH_PATTERNS: Array<{ pattern: RegExp; score: number; reason: string }> = [
  { pattern: /auth|permission|rbac|acl|oauth|secret|token/i, score: 5, reason: "authentication or permission logic changed" },
  { pattern: /schema|migration|prisma|drizzle|sql|db\//i, score: 4, reason: "schema or persistence contract changed" },
  { pattern: /config|env|settings|feature-flag/i, score: 4, reason: "configuration behavior changed" },
  { pattern: /api|route|controller|handler|public/i, score: 3, reason: "public interface changed" },
  { pattern: /queue|worker|job|retry|cron/i, score: 3, reason: "background processing behavior changed" }
];

export function buildJobKey(payload: GitHubReviewJobPayload): string {
  return [
    payload.owner,
    payload.repo,
    payload.prNumber,
    payload.headSha,
    payload.trigger,
    payload.mentionCommand ?? "none"
  ].join(":");
}

export function isReviewableFile(file: PullRequestFile): boolean {
  return !GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(file.path));
}

export function estimateDiffLines(file: PullRequestFile): number {
  if (!file.patch) {
    return Math.max(file.additions + file.deletions, 1);
  }

  return file.patch
    .split("\n")
    .filter((line) => line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))
    .length;
}

export function estimateTokens(file: PullRequestFile): number {
  const patchSize = file.patch?.length ?? (file.additions + file.deletions) * 48;
  return Math.max(64, Math.ceil(patchSize / 4));
}

export function assessFileRisk(file: PullRequestFile): FileRiskAssessment {
  let score = 0;
  const reasons: string[] = [];

  for (const rule of HIGH_RISK_PATH_PATTERNS) {
    if (rule.pattern.test(file.path)) {
      score += rule.score;
      reasons.push(rule.reason);
    }
  }

  if (file.status === "removed" && /\.test\.|\.spec\./i.test(file.path)) {
    score += 4;
    reasons.push("test file was removed");
  }

  if (file.patch?.match(/^-.*\b(expect|assert|it|describe|test)\(/m)) {
    score += 4;
    reasons.push("test assertions were removed");
  }

  if (file.patch?.match(/^\+.*\bTODO\b/m)) {
    score += 1;
    reasons.push("new todo markers added in changed code");
  }

  if ((file.additions + file.deletions) > 500) {
    score += 3;
    reasons.push("large diff may hide multiple behavior changes");
  }

  if (file.status === "renamed") {
    score += 1;
    reasons.push("renamed file may affect imports or routing");
  }

  if (reasons.length === 0) {
    reasons.push("general code change");
  }

  const risk = riskFromScore(score);

  return {
    path: file.path,
    risk,
    score,
    reasons: unique(reasons),
    diffLines: estimateDiffLines(file),
    estimatedTokens: estimateTokens(file)
  };
}

export function riskFromScore(score: number): RiskLevel {
  if (score >= 8) {
    return "critical";
  }
  if (score >= 5) {
    return "high";
  }
  if (score >= 2) {
    return "medium";
  }
  return "low";
}

export function determineReviewMode(totalFiles: number, totalDiffLines: number, limits: ReviewLimits): ReviewMode {
  if (totalFiles <= limits.smallPrMaxFiles && totalDiffLines <= limits.smallPrMaxDiffLines) {
    return "full";
  }
  if (totalFiles <= limits.largePrMaxFiles && totalDiffLines <= limits.largePrMaxDiffLines) {
    return "targeted";
  }
  return "summary";
}

export function findDiffPosition(file: PullRequestFile, patterns: RegExp[]): number | undefined {
  if (!file.patch) {
    return undefined;
  }

  let position = 0;
  let seenHunk = false;

  for (const line of file.patch.split("\n")) {
    if (line.startsWith("@@")) {
      seenHunk = true;
      continue;
    }

    if (!seenHunk) {
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    position += 1;

    if (patterns.some((pattern) => pattern.test(line))) {
      return position;
    }
  }

  return undefined;
}

export function toSeverityWeight(severity: RiskLevel): number {
  switch (severity) {
    case "critical":
      return 4;
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
  }
}

export function directoryKey(path: string): string {
  const parts = path.split("/");
  return parts.slice(0, Math.min(parts.length, 2)).join("/");
}

export function basenameWithoutExtension(path: string): string {
  const fileName = path.split("/").at(-1) ?? path;
  return fileName.replace(/\.[^.]+$/, "");
}

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

