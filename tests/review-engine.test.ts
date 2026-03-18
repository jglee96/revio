import test from "node:test";
import assert from "node:assert/strict";
import { isManualReviewCommand } from "@revio/github-adapter";
import { planReviewRun } from "@revio/review-engine";
import { DEFAULT_REVIEW_LIMITS, type ReviewFinding, type ReviewRequest } from "@revio/review-domain";
import { mergeReviewFindings } from "@revio/review-engine";

test("planReviewRun switches to summary mode for oversized pull requests", () => {
  const request: ReviewRequest = {
    owner: "acme",
    repo: "rocket",
    prNumber: 42,
    headSha: "head",
    baseSha: "base",
    githubToken: "token",
    trigger: "auto",
    files: Array.from({ length: DEFAULT_REVIEW_LIMITS.largePrMaxFiles + 5 }, (_, index) => ({
      path: `src/feature-${index}/auth-service.ts`,
      status: "modified",
      additions: 40,
      deletions: 20,
      patch: "@@ -1,1 +1,2 @@\n-import { allow } from './policy'\n+import { allow } from './policy'\n+const token = getToken()"
    }))
  };

  const plan = planReviewRun(request);

  assert.equal(plan.mode, "summary");
  assert.ok(plan.shards.length > 0);
  assert.match(plan.notes.join(" "), /degraded summary mode/i);
});

test("mergeReviewFindings deduplicates repeated comments and caps inline findings", () => {
  const findings: ReviewFinding[] = [
    {
      id: "1",
      title: "Public contract changed",
      body: "Review exported type changes.",
      filePath: "src/api/routes.ts",
      severity: "high",
      confidence: 0.9,
      category: "api",
      diffPosition: 10
    },
    {
      id: "2",
      title: "Public contract changed",
      body: "Review exported type changes.",
      filePath: "src/api/routes.ts",
      severity: "medium",
      confidence: 0.7,
      category: "api",
      diffPosition: 11
    },
    {
      id: "3",
      title: "Permission-sensitive logic changed",
      body: "Review auth flow changes.",
      filePath: "src/auth/service.ts",
      severity: "critical",
      confidence: 0.95,
      category: "auth"
    }
  ];

  const merged = mergeReviewFindings(findings, "targeted", 1);

  assert.equal(merged.inlineFindings.length, 1);
  assert.equal(merged.summaryFindings.length, 1);
  assert.match(merged.body, /고위험 변경 중심 리뷰/);
});

test("manual review command parser recognizes review and recheck mentions", () => {
  assert.equal(isManualReviewCommand("@revio review", "revio"), "review");
  assert.equal(isManualReviewCommand("please @revio recheck this", "revio"), "recheck");
  assert.equal(isManualReviewCommand("hello world", "revio"), null);
});
