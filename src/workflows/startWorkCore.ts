import type { IssueSummary } from "../types";

export interface ParsedIssueToken {
  kind: "issueNumber" | "issueUrl";
  raw: string;
  number?: number;
  owner?: string;
  repo?: string;
  url?: string;
}

const issueUrlPattern = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)(?:[/?#].*)?$/i;
const repoIssueShorthandPattern = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;
const httpsUrlPattern = /^https:\/\/\S+$/i;

export function parseIssuesInput(raw: string): { issues: ParsedIssueToken[]; references: string[]; invalid: string[] } {
  const tokens = tokenize(raw);
  const issues: ParsedIssueToken[] = [];
  const references: string[] = [];
  const invalid: string[] = [];

  for (const token of tokens) {
    const numberMatch = token.match(/^#?([1-9]\d*)$/);
    if (numberMatch) {
      const number = Number.parseInt(numberMatch[1], 10);
      if (Number.isSafeInteger(number)) {
        issues.push({ kind: "issueNumber", raw: token, number });
      } else {
        invalid.push(token);
      }
      continue;
    }

    const shorthandMatch = token.match(repoIssueShorthandPattern);
    if (shorthandMatch && shorthandMatch[2] !== "." && shorthandMatch[2] !== "..") {
      const [, owner, repo, numRaw] = shorthandMatch;
      const number = Number.parseInt(numRaw, 10);
      if (Number.isSafeInteger(number)) {
        issues.push({
          kind: "issueUrl",
          raw: token,
          owner,
          repo,
          number,
          url: `https://github.com/${owner}/${repo}/issues/${number}`
        });
      } else {
        invalid.push(token);
      }
      continue;
    }

    const issueMatch = token.match(issueUrlPattern);
    if (issueMatch && issueMatch[2] !== "." && issueMatch[2] !== "..") {
      const number = Number.parseInt(issueMatch[3], 10);
      if (Number.isSafeInteger(number)) {
        issues.push({
          kind: "issueUrl",
          raw: token,
          owner: issueMatch[1],
          repo: issueMatch[2],
          number,
          url: token
        });
      } else {
        invalid.push(token);
      }
      continue;
    }
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\S*$/i.test(token)) {
      invalid.push(token);
      continue;
    }

    if (httpsUrlPattern.test(token)) {
      references.push(token);
      continue;
    }

    invalid.push(token);
  }

  return {
    issues: dedupeIssueTokens(issues),
    references: dedupeStrings(references),
    invalid
  };
}

export function buildIssueBranchName(
  issues: ReadonlyArray<{ number: number; title: string; owner: string; repo: string }>,
  crossRepository = false
): string {
  const primary = issues[0];
  if (!primary) throw new Error("Start Work requires at least one open GitHub issue.");
  const slug = slugify(primary.title).slice(0, 48).replace(/-+$/, "");
  const coordinator = `${primary.owner}/${primary.repo}`.toLowerCase();
  if (crossRepository || issues.some((issue) => `${issue.owner}/${issue.repo}`.toLowerCase() !== coordinator)) {
    return `issue/${coordinator}/${primary.number}-${slug}`;
  }
  return `${issues.length === 1 ? "issue" : "issues"}/${issues.map((issue) => issue.number).join("-")}-${slug}`;
}

export function buildWorkInstructions(
  branch: string,
  issues: ReadonlyArray<{ owner: string; repo: string; number: number; title: string; url: string; body: string }>,
  references: readonly string[]
): string {
  const lines: string[] = [
    `Work on branch ${JSON.stringify(branch)}.`,
    "",
    "Primary GitHub issues:"
  ];

  for (const issue of issues) {
    lines.push(`- ${issue.owner}/${issue.repo}#${issue.number}: ${issue.title} (${issue.url})`);
  }

  if (references.length > 0) {
    lines.push("", "Additional reference URLs:");
    for (const reference of references) {
      lines.push(`- ${reference}`);
    }
  }

  lines.push("", "Issue details:");
  for (const issue of issues) {
    lines.push(
      "",
      `## ${issue.owner}/${issue.repo}#${issue.number}: ${issue.title}`,
      issue.body.trim() || "(No issue description provided)"
    );
  }

  return lines.join("\n");
}

export function tokenize(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/-+/g, "-") || "work-item";
}

function dedupeIssueTokens(tokens: ParsedIssueToken[]): ParsedIssueToken[] {
  const unique = new Map<string, ParsedIssueToken>();
  for (const token of tokens) {
    const key = token.kind === "issueNumber"
      ? `number:${token.number}`
      : `issue:${token.owner}/${token.repo}#${token.number}`.toLowerCase();
    if (!unique.has(key)) {
      unique.set(key, token);
    }
  }
  return Array.from(unique.values());
}

function dedupeStrings(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    unique.add(value);
  }
  return Array.from(unique.values());
}
export function issuePickerItems(openIssues: IssueSummary[]) {
  return [
    {
      label: "$(edit) Enter issue numbers, owner/repo#number, or URLs manually",
      description: "e.g. #42, owner/repo#42, GitHub issue URLs, and HTTPS reference URLs",
      value: "__manual_entry__"
    },
    ...openIssues.map((issue) => ({
      label: `#${issue.number} ${issue.title}`,
      description: `state: ${issue.state} | comments: ${issue.commentsCount}`,
      detail: `@${issue.author}${issue.labels.length ? ` | labels: ${issue.labels.join(", ")}` : ""}`,
      issue
    }))
  ];
}
