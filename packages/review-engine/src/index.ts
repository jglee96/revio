import {
  DEFAULT_REVIEW_LIMITS,
  assessFileRisk,
  basenameWithoutExtension,
  determineReviewMode,
  directoryKey,
  isReviewableFile,
  toSeverityWeight,
  type FileRiskAssessment,
  type FinalReview,
  type PullRequestFile,
  type ReviewFinding,
  type ReviewGroup,
  type ReviewLimits,
  type ReviewPlan,
  type ReviewRequest,
  type ReviewShard
} from "@revio/review-domain";

export function planReviewRun(
  request: ReviewRequest,
  overrides: Partial<Pick<ReviewLimits, "maxInlineComments">> = {}
): ReviewPlan {
  const limits: ReviewLimits = {
    ...DEFAULT_REVIEW_LIMITS,
    ...overrides
  };

  const reviewableFiles = request.files.filter(isReviewableFile);
  const skippedFiles = request.files.filter((file) => !isReviewableFile(file)).map((file) => file.path);
  const scoredFiles = reviewableFiles.map(assessFileRisk);
  const totalDiffLines = scoredFiles.reduce((sum, item) => sum + item.diffLines, 0);
  const mode = determineReviewMode(reviewableFiles.length, totalDiffLines, limits);
  const groups = buildHeuristicGroups(reviewableFiles, scoredFiles);
  const selectedGroups = selectGroupsForMode(groups, mode);
  const shards = packGroupsIntoShards(selectedGroups, limits, mode);
  const notes = buildNotes(mode, skippedFiles);

  return {
    mode,
    scoredFiles,
    groups,
    shards,
    skippedFiles,
    totalFiles: reviewableFiles.length,
    totalDiffLines,
    notes
  };
}

export function mergeReviewFindings(
  findings: ReviewFinding[],
  mode: ReviewPlan["mode"],
  maxInlineComments: number
): FinalReview {
  const deduped = dedupeFindings(findings).sort((left, right) => {
    const severityDiff = toSeverityWeight(right.severity) - toSeverityWeight(left.severity);
    if (severityDiff !== 0) {
      return severityDiff;
    }
    return right.confidence - left.confidence;
  });

  const inlineFindings = deduped.filter((finding) => finding.diffPosition).slice(0, maxInlineComments);
  const inlineIds = new Set(inlineFindings.map((finding) => finding.id));
  const summaryFindings = deduped.filter((finding) => !inlineIds.has(finding.id));

  return {
    body: renderReviewBody(mode, inlineFindings, summaryFindings),
    inlineFindings,
    summaryFindings
  };
}

export function renderReviewBody(
  mode: ReviewPlan["mode"],
  inlineFindings: ReviewFinding[],
  summaryFindings: ReviewFinding[]
): string {
  const headline =
    mode === "full"
      ? "자동 리뷰를 완료했습니다."
      : mode === "targeted"
        ? "대형 PR 모드로 고위험 변경 중심 리뷰를 완료했습니다."
        : "초대형 PR 요약 모드로 리뷰를 완료했습니다.";

  const lines = [
    headline,
    "",
    `- 인라인 코멘트: ${inlineFindings.length}개`,
    `- 요약 finding: ${summaryFindings.length}개`
  ];

  if (summaryFindings.length > 0) {
    lines.push("", "## 주요 finding");
    for (const finding of summaryFindings.slice(0, 8)) {
      lines.push(`- \`${finding.filePath}\`: ${finding.title}`);
    }
  }

  return lines.join("\n");
}

function buildHeuristicGroups(files: PullRequestFile[], scoredFiles: FileRiskAssessment[]): ReviewGroup[] {
  const scoreByPath = new Map(scoredFiles.map((item) => [item.path, item]));
  const groups = new Map<string, ReviewGroup>();

  for (const file of files) {
    const score = scoreByPath.get(file.path);
    if (!score) {
      continue;
    }

    const id = directoryKey(file.path);
    const existing = groups.get(id);
    const linkedGroupIds = inferLinkedGroups(file, files)
      .map(directoryKey)
      .filter((linked) => linked !== id);

    if (!existing) {
      groups.set(id, {
        id,
        filePaths: [file.path],
        reasons: [...score.reasons],
        maxRisk: score.risk,
        diffLines: score.diffLines,
        estimatedTokens: score.estimatedTokens,
        linkedGroupIds
      });
      continue;
    }

    existing.filePaths.push(file.path);
    existing.reasons = unique([...existing.reasons, ...score.reasons]);
    existing.maxRisk = moreSevereRisk(existing.maxRisk, score.risk);
    existing.diffLines += score.diffLines;
    existing.estimatedTokens += score.estimatedTokens;
    existing.linkedGroupIds = unique([...existing.linkedGroupIds, ...linkedGroupIds]);
  }

  return Array.from(groups.values()).sort((left, right) => {
    const riskDiff = toSeverityWeight(right.maxRisk) - toSeverityWeight(left.maxRisk);
    if (riskDiff !== 0) {
      return riskDiff;
    }
    return right.diffLines - left.diffLines;
  });
}

function inferLinkedGroups(file: PullRequestFile, files: PullRequestFile[]): string[] {
  if (!file.patch) {
    return [];
  }

  const basenames = files.map((item) => basenameWithoutExtension(item.path));
  const matches = basenames.filter((name) => {
    return new RegExp(escapeForRegex(name), "i").test(file.patch ?? "");
  });

  return files
    .filter((candidate) => matches.includes(basenameWithoutExtension(candidate.path)))
    .map((candidate) => candidate.path);
}

function selectGroupsForMode(groups: ReviewGroup[], mode: ReviewPlan["mode"]): ReviewGroup[] {
  if (mode === "full") {
    return groups;
  }

  if (mode === "targeted") {
    return groups.filter((group, index) => {
      return group.maxRisk === "critical" || group.maxRisk === "high" || index < 12;
    });
  }

  return groups.filter((group, index) => {
    return group.maxRisk === "critical" || group.maxRisk === "high" || index < 6;
  });
}

function packGroupsIntoShards(
  groups: ReviewGroup[],
  limits: ReviewLimits,
  mode: ReviewPlan["mode"]
): ReviewShard[] {
  const shards: ReviewShard[] = [];

  for (const group of groups) {
    const current = shards.at(-1);

    if (
      current &&
      current.filePaths.length + group.filePaths.length <= limits.maxShardFiles &&
      current.diffLines + group.diffLines <= limits.maxShardDiffLines &&
      current.estimatedTokens + group.estimatedTokens <= limits.maxShardTokens
    ) {
      current.groupIds.push(group.id);
      current.filePaths.push(...group.filePaths);
      current.reasons = unique([...current.reasons, ...group.reasons]).slice(0, 8);
      current.diffLines += group.diffLines;
      current.estimatedTokens += group.estimatedTokens;
      continue;
    }

    shards.push({
      id: `shard-${shards.length + 1}`,
      groupIds: [group.id],
      filePaths: [...group.filePaths],
      reasons: [...group.reasons].slice(0, 8),
      diffLines: group.diffLines,
      estimatedTokens: group.estimatedTokens,
      summaryOnly: mode === "summary"
    });
  }

  return shards;
}

function dedupeFindings(findings: ReviewFinding[]): ReviewFinding[] {
  const byKey = new Map<string, ReviewFinding>();

  for (const finding of findings) {
    const key = `${finding.filePath}:${finding.title.trim().toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, finding);
      continue;
    }

    if (toSeverityWeight(finding.severity) > toSeverityWeight(existing.severity) || finding.confidence > existing.confidence) {
      byKey.set(key, finding);
    }
  }

  return Array.from(byKey.values());
}

function buildNotes(mode: ReviewPlan["mode"], skippedFiles: string[]): string[] {
  const notes: string[] = [];

  if (mode === "targeted") {
    notes.push("large pull request detected; prioritizing high-risk shards");
  }

  if (mode === "summary") {
    notes.push("oversized pull request detected; degraded summary mode enabled");
  }

  if (skippedFiles.length > 0) {
    notes.push(`skipped ${skippedFiles.length} generated or binary files`);
  }

  return notes;
}

function moreSevereRisk(left: FileRiskAssessment["risk"], right: FileRiskAssessment["risk"]): FileRiskAssessment["risk"] {
  return toSeverityWeight(left) >= toSeverityWeight(right) ? left : right;
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}
