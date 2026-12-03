import type { PullRequestReviewCommentInput } from "./githubCore";
import type { PullRequestFile } from "./types";

const priorityColors = { High: "🔴", Medium: "🟠", Low: "🔵" } as const;
type Priority = keyof typeof priorityColors;
const findingHeading = /^### (?:[🔴🟠🔵] )?(High|Medium|Low) `(.+)`[ \t]*$/u;

interface Finding {
  priority: Priority;
  location: string;
  body: string;
}

export function extractReviewEvidenceRequests(content: string): {
  draft: string;
  requests: Array<{ path: string; line?: number }>;
} {
  const normalized = content.replace(/\r\n/g, "\n");
  const block = /^\x60{3}cmsis-dev-evidence[ \t]*\n([\s\S]*?)\n\x60{3}[ \t]*$/gm;
  const requestBlock = block.exec(normalized)?.[1];
  const draft = normalized.replace(block, "").trim();
  const requests: Array<{ path: string; line?: number }> = [];
  if (requestBlock && requestBlock.length <= 4_000) {
    try {
      const parsed: unknown = JSON.parse(requestBlock);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item.path !== "string" || item.path.length > 250 || !item.path.trim() ||
              /[\x00-\x1f]/.test(item.path) || (item.line !== undefined && (!Number.isSafeInteger(item.line) || item.line < 1))) continue;
          if (requests.some(request => request.path === item.path && request.line === item.line)) continue;
          requests.push({ path: item.path, line: item.line });
          if (requests.length === 4) break;
        }
      }
    } catch {
      // Keep the usable draft when the model returns malformed requests.
    }
  }
  return { draft, requests };
}

export function formatPullRequestReviewDraft(content: string): string {
  const markdown = content.replace(/\r\n/g, "\n").trim()
    .replace(/^(`{3,}|~{3,})markdown[ \t]*\n(## Findings\n[\s\S]*?)\n\1$/, "$2");
  return stripReviewCodeBlocks(markdown).split("\n").map((line) => {
    const heading = findingHeading.exec(line);
    return heading ? `### ${priorityColors[heading[1] as Priority]} ${heading[1]} \`${heading[2]}\`` : line;
  }).join("\n").trim();
}

export function parsePullRequestReviewDraft(output: string, textOnly: boolean): { body: string; findings: Finding[] } {
  const content = output.replace(/\r\n/g, "\n")
    .replace(/^> Model:[^\n]*\n(?:> (?:Reasoning Effort|Metrics):[^\n]*\n)*\n/, "").trim();
  if (!textOnly) return { body: content, findings: [] };
  const markdown = stripReviewCodeBlocks(content).replace(/^#{2,6} Inline suggestions:?[ \t]*$/gim, "").trim();
  if (!/^## Findings[ \t]*(?:\n|$)/.test(markdown)) {
    return { body: markdown, findings: [] };
  }

  const sections = markdown.replace(/^## Findings[^\n]*\n?/, "")
    .split(/^## Limitations[ \t]*$/m, 1)[0].split(/(?=^### )/m);
  const findings: Finding[] = [];
  const body: string[] = [];
  for (const section of sections) {
    const text = section.trim();
    if (!text || /^No actionable findings\.?$/i.test(text)) continue;
    const [header, ...lines] = text.split("\n");
    const heading = findingHeading.exec(header);
    if (!heading) {
      body.push(text);
      continue;
    }
    const comment = lines.join("\n").trim();
    if (comment) findings.push({ priority: heading[1] as Priority, location: heading[2], body: comment });
  }
  return { body: body.join("\n\n"), findings };
}

export function buildPullRequestReview(
  draft: ReturnType<typeof parsePullRequestReviewDraft>,
  files: readonly PullRequestFile[]
): { body: string; comments: PullRequestReviewCommentInput[] } {
  const commentableLines = new Map(files.map((file) => [file.filename, parseCommentablePatchLines(file.patch ?? "")]));
  const comments: PullRequestReviewCommentInput[] = [];
  const body = [draft.body];
  for (const finding of draft.findings) {
    const badge = `${priorityColors[finding.priority]} **${finding.priority}**`;
    const anchor = /^(.+):(\d+)$/.exec(finding.location);
    if (anchor && commentableLines.get(anchor[1])?.has(Number(anchor[2]))) {
      comments.push({ path: anchor[1], line: Number(anchor[2]), side: "RIGHT", body: `${badge} ${finding.body}` });
    } else {
      body.push(`${badge} \`${finding.location}\`\n\n${finding.body}`);
    }
  }
  return { body: body.filter(Boolean).join("\n\n"), comments };
}

function stripReviewCodeBlocks(markdown: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
    } else if (delimiter) {
      fence = delimiter[1];
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

function parseCommentablePatchLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let newLine = 0;
  let remaining = 0;
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      remaining = Number(hunk[2] ?? 1);
    } else if (remaining > 0 && (line.startsWith("+") || line.startsWith(" "))) {
      lines.add(newLine++);
      remaining--;
    }
  }
  return lines;
}
