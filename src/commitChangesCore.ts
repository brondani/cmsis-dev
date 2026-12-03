import { isSensitiveRepositoryPath, omittedSensitiveContent } from "./reviewPaths";
import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { assertGitOperationReady, runGitCommand, tryRunGitCommand } from "./localGitCore";

export interface CommitCandidate {
  path: string;
  status: string;
  untracked: boolean;
  fingerprint: string;
}

export interface CommitSnapshot {
  branch: string;
  head: string;
  index: string;
  status: string;
  candidates: CommitCandidate[];
}

const git = (root: string, args: string[]) => runGitCommand(root, ["--literal-pathspecs", ...args]);

function isExcludedPath(absolute: string, excludedDirectories: string[]): boolean {
  return excludedDirectories.some((directory) => {
    const relative = path.relative(directory, absolute);
    return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  });
}

function indexEntries(index: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const record of index.split("\0").filter(Boolean)) {
    const file = record.slice(record.indexOf("\t") + 1);
    entries.set(file, `${entries.get(file) ?? ""}${record}\0`);
  }
  return entries;
}

function changedPaths<T>(expected: Map<string, T>, actual: Map<string, T>): string[] {
  return [...new Set([...expected.keys(), ...actual.keys()])].filter((file) => expected.get(file) !== actual.get(file));
}

function summarizePaths(files: string[]): string {
  return files.slice(0, 8).map((file) => JSON.stringify(file)).join(", ") + (files.length > 8 ? ` (and ${files.length - 8} more)` : "");
}

export function assertCommitOperationReady(root: string, action = "Commit Changes"): Promise<void> {
  return assertGitOperationReady(root, action);
}

export async function snapshotCommitChanges(root: string, excludedDirectories: string[] = []): Promise<CommitSnapshot> {
  const branch = (await tryRunGitCommand(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim();
  if (!branch) throw new Error("Commit Changes requires an active local branch, not detached HEAD.");
  const head = (await tryRunGitCommand(root, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!head) throw new Error("Commit Changes requires a repository with an existing commit.");
  await assertCommitOperationReady(root);
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const rawIndex = await git(root, ["ls-files", "--stage", "-z"]);
  const index = rawIndex.split("\0").filter((record) => record && !isExcludedPath(
    path.resolve(root, record.slice(record.indexOf("\t") + 1)), excludedDirectories
  )).join("\0");
  const candidates: CommitCandidate[] = [];
  for (const record of status.split("\0").filter(Boolean)) {
    const code = record.slice(0, 2);
    const file = record.slice(3);
    if (code.includes("U") || code === "AA" || code === "DD") throw new Error("Resolve all Git conflicts before using Commit Changes.");
    if (code === "!!") continue;
    const absolute = path.resolve(root, file);
    const relative = path.relative(root, absolute);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
      throw new Error("Git returned a path outside the repository.");
    }
    if (isExcludedPath(absolute, excludedDirectories)) continue;
    let fingerprint: string;
    try {
      const stat = await fs.lstat(absolute);
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Submodules, directories and special files are not supported by Commit Changes: ${JSON.stringify(file)}.`);
      const hash = createHash("sha256").update(String(stat.mode));
      if (stat.isSymbolicLink()) {
        hash.update(await fs.readlink(absolute));
      } else {
        for await (const chunk of createReadStream(absolute)) hash.update(chunk);
      }
      fingerprint = hash.digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fingerprint = "deleted";
    }
    candidates.push({ path: file, status: code, untracked: code === "??", fingerprint });
  }
  return { branch, head, index, status: candidates.map((candidate) => `${candidate.status} ${candidate.path}`).join("\0"), candidates };
}

export async function assertCommitSnapshot(root: string, expected: CommitSnapshot, excludedDirectories: string[] = []): Promise<void> {
  const actual = await snapshotCommitChanges(root, excludedDirectories);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const details: string[] = [];
    if (actual.branch !== expected.branch) details.push(`Branch changed: ${JSON.stringify(expected.branch)} → ${JSON.stringify(actual.branch)}.`);
    if (actual.head !== expected.head) details.push(`HEAD changed: ${expected.head} → ${actual.head}.`);
    const staged = changedPaths(indexEntries(expected.index), indexEntries(actual.index));
    if (staged.length) details.push(`Staging changed: ${summarizePaths(staged)}.`);
    const files = changedPaths(
      new Map(expected.candidates.map((candidate) => [candidate.path, JSON.stringify(candidate)])),
      new Map(actual.candidates.map((candidate) => [candidate.path, JSON.stringify(candidate)]))
    );
    if (files.length) details.push(`Files changed: ${summarizePaths(files)}.`);
    throw new Error(`Repository branch, index or files changed during review. ${details.join(" ")} Run Commit Changes again to review the current changes.`);
  }
}

export async function describeCommitCandidates(root: string, snapshot: CommitSnapshot): Promise<string> {
  const sections: string[] = [];
  let remaining = 60000;
  for (const candidate of snapshot.candidates) {
    if (isSensitiveRepositoryPath(candidate.path)) {
      sections.push(`File: ${JSON.stringify(candidate.path)}; status: ${candidate.status}\n${omittedSensitiveContent}`);
      continue;
    }
    let patch: string;
    if (candidate.untracked) {
      const absolute = path.resolve(root, candidate.path);
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) {
        patch = `Symbolic link target: ${await fs.readlink(absolute)}`;
      } else {
        const handle = await fs.open(absolute, "r");
        try {
          const buffer = Buffer.alloc(4001);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          patch = buffer.subarray(0, bytesRead).includes(0) ? "[Binary file]" : buffer.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
      }
    } else {
      patch = await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--", candidate.path]);
    }
    const excerpt = patch.slice(0, Math.min(4000, Math.max(0, remaining)));
    remaining -= excerpt.length;
    sections.push(`File: ${JSON.stringify(candidate.path)}; status: ${candidate.status}\n${excerpt}${excerpt.length < patch.length ? "\n[Truncated]" : ""}`);
  }
  return sections.join("\n\n");
}

export function parseCommitProposal(content: string, candidates: CommitCandidate[]): string[] {
  const value: unknown = JSON.parse(content.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, ""));
  if (!value || typeof value !== "object" || !Array.isArray((value as { files?: unknown }).files)) {
    throw new Error("The model must return a JSON object with a files array.");
  }
  const files = (value as { files: unknown[] }).files;
  const allowed = new Set(candidates.map((candidate) => candidate.path));
  if (!files.length || files.some((file) => typeof file !== "string" || !allowed.has(file))) {
    throw new Error("The model proposed empty or unknown file paths. No changes were staged or committed.");
  }
  return [...new Set(files as string[])];
}

export function validateCommitSubject(value: string): string | undefined {
  if (!value.trim() || /[\r\n\x00-\x1f\x7f]/.test(value)) return "Enter a nonempty, single-line commit message without control characters.";
  if (value.trim().length > 72) return "Keep the commit message at 72 characters or fewer.";
  return undefined;
}

export async function commitApprovedChanges(root: string, snapshot: CommitSnapshot, selected: string[], subject: string, excludedDirectories: string[] = [], checkCancellation: () => void = () => undefined): Promise<{ hash: string; branch: string }> {
  const validation = validateCommitSubject(subject);
  if (validation) throw new Error(validation);
  const allowed = new Set(snapshot.candidates.map((candidate) => candidate.path));
  if (!selected.length || new Set(selected).size !== selected.length || selected.some((file) => !allowed.has(file))) {
    throw new Error("Select only files from the reviewed repository changes.");
  }
  await assertCommitSnapshot(root, snapshot, excludedDirectories);
  const newFiles = selected.filter((file) => snapshot.candidates.find((candidate) => candidate.path === file)!.untracked);
  checkCancellation();
  try {
    if (newFiles.length) await git(root, ["add", "--", ...newFiles]);
    // --only stages the full selected working-tree paths while preserving unrelated index entries.
    await git(root, ["commit", "--only", "-m", subject.trim(), "--", ...selected]);
  } catch (error) {
    const head = (await tryRunGitCommand(root, ["rev-parse", "HEAD"]))?.trim();
    if (head && head !== snapshot.head) {
      throw new Error(`Git reported an error after HEAD changed to ${head}. Inspect the repository before retrying: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw new Error(`Commit failed; selected new files may remain staged. Existing staged changes were not intentionally reset. ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const hash = (await git(root, ["rev-parse", `refs/heads/${snapshot.branch}`])).trim();
    return { hash, branch: snapshot.branch };
  } catch (error) {
    throw new Error(`Git commit succeeded, but its branch hash could not be read. Inspect the repository before retrying. ${error instanceof Error ? error.message : String(error)}`);
  }
}
