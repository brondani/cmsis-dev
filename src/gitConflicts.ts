import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { assertGitOperationReady, runGitCommand, tryRunGitCommand } from "./localGitCore";

export interface RebaseConflict {
  path: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  current: string;
}

export interface RebaseResolution {
  resolved: boolean;
  reason: string;
  contextPaths?: string[];
  files: Array<{ path: string; content: string | null; confidence: "high"; reason: string }>;
}

const MAX_CONTENT_BYTES = 1_000_000;
const MAX_CONFLICT_FILES = 200;

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7}|\|{7})/m;

export function gitWithLiteralPaths(root: string, args: string[]): Promise<string> {
  return runGitCommand(root, ["--literal-pathspecs", ...args]);
}

function hasConflictMarkers(text: string): boolean {
  return CONFLICT_MARKER.test(text);
}

function isBoundedUtf8(text: string, byteLength: number): boolean {
  return byteLength <= MAX_CONTENT_BYTES && !text.includes("\u0000") && Buffer.byteLength(text, "utf8") === byteLength;
}

async function readBlobText(root: string, oid: string): Promise<string | undefined> {
  const sizeRaw = await tryRunGitCommand(root, ["cat-file", "-s", oid]);
  if (sizeRaw === undefined) return undefined;
  const size = Number(sizeRaw.trim());
  if (!Number.isFinite(size) || size < 0 || size > MAX_CONTENT_BYTES) return undefined;
  const content = await tryRunGitCommand(root, ["cat-file", "blob", oid]);
  if (content === undefined) return undefined;
  if (!isBoundedUtf8(content, size)) return undefined;
  const digest = createHash(oid.length === 64 ? "sha256" : "sha1")
    .update(`blob ${size}\0`).update(content, "utf8").digest("hex");
  return digest === oid ? content : undefined;
}

async function readWorktreeText(absolute: string): Promise<string | undefined> {
  try {
    const buffer = await fs.readFile(absolute);
    if (buffer.length > MAX_CONTENT_BYTES || buffer.includes(0)) return undefined;
    const text = buffer.toString("utf8");
    return Buffer.from(text, "utf8").equals(buffer) ? text : undefined;
  } catch {
    return undefined;
  }
}

// Reject paths that escape the repository, live in .git, or sit behind a symlinked ancestor.
async function safeWorktreePath(root: string, relative: string): Promise<string | undefined> {
  const absolute = path.resolve(root, relative);
  const normalized = path.relative(root, absolute);
  if (!normalized || normalized === ".." || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) {
    return undefined;
  }
  const segments = normalized.split(path.sep);
  if (segments.some((segment) => segment === ".git" || segment === "")) return undefined;
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) return undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") break;
      throw error;
    }
  }
  return absolute;
}

interface UnmergedEntry {
  mode: string;
  oid: string;
  stage: string;
}

export function unmergedEntries(index: string): Map<string, UnmergedEntry[]> {
  const map = new Map<string, UnmergedEntry[]>();
  for (const record of index.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, oid, stage] = record.slice(0, tab).split(" ");
    if (stage === "0") continue;
    const file = record.slice(tab + 1);
    const list = map.get(file) ?? [];
    list.push({ mode, oid, stage });
    map.set(file, list);
  }
  return map;
}

export async function analyzeConflicts(
  root: string,
  unmerged: Map<string, UnmergedEntry[]>
): Promise<{ ok: true; conflicts: RebaseConflict[] } | { ok: false; reason: string }> {
  if (unmerged.size > MAX_CONFLICT_FILES) {
    return { ok: false, reason: `Git reported ${unmerged.size} conflicted files, more than Auto Rebase resolves automatically.` };
  }
  const indexedPaths = (await gitWithLiteralPaths(root, ["ls-files", "-z"])).split("\0").filter(Boolean);
  const indexedSet = new Set(indexedPaths);
  const conflicts: RebaseConflict[] = [];
  for (const [file, entries] of unmerged) {
    const collisionMatch = file.match(/^(.+)~(?:HEAD|Updated upstream|Stashed changes|[0-9a-f]{7,64}(?: \(.*\))?)$/);
    if (collisionMatch) {
      const basePath = collisionMatch[1];
      if (indexedSet.has(basePath) || indexedPaths.some((entry) => entry !== file && entry.startsWith(`${basePath}/`))) {
        return { ok: false, reason: `Conflict in ${JSON.stringify(file)} involves a file/directory path collision and is handed to chat.` };
      }
    }
    const stages = new Map(entries.map((entry) => [entry.stage, entry]));
    if (stages.size < 2 || entries.some((entry) => !["100644", "100755"].includes(entry.mode)) || new Set(entries.map((entry) => entry.mode)).size !== 1) {
      return { ok: false, reason: `Conflict in ${JSON.stringify(file)} involves an unsupported file type or ambiguous mode change.` };
    }
    const absolute = await safeWorktreePath(root, file);
    if (!absolute) {
      return { ok: false, reason: `Conflict path ${JSON.stringify(file)} is unsafe to touch and is handed to chat.` };
    }
    try {
      const stat = await fs.lstat(absolute);
      if (stat.size > MAX_CONTENT_BYTES && stat.isFile()) {
        return { ok: false, reason: `Conflict in ${JSON.stringify(file)} is too large to resolve automatically.` };
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, reason: `Conflict path ${JSON.stringify(file)} is not a regular file in the working tree and is handed to chat.` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: false, reason: `Conflict path ${JSON.stringify(file)} is missing from the working tree (such as a file/directory conflict) and is handed to chat.` };
      }
      throw error;
    }
    const base = stages.has("1") ? await readBlobText(root, stages.get("1")!.oid) : null;
    const ours = stages.has("2") ? await readBlobText(root, stages.get("2")!.oid) : null;
    const theirs = stages.has("3") ? await readBlobText(root, stages.get("3")!.oid) : null;
    const current = await readWorktreeText(absolute);
    if (base === undefined || ours === undefined || theirs === undefined || current === undefined) {
      return { ok: false, reason: `Conflict in ${JSON.stringify(file)} is binary or too large to resolve automatically and is handed to chat.` };
    }
    conflicts.push({ path: file, base, ours, theirs, current });
  }
  conflicts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, conflicts };
}

export function validateResolution(
  resolution: RebaseResolution | undefined,
  conflicts: RebaseConflict[]
): { ok: true; files: RebaseResolution["files"] } | { ok: false; reason: string } {
  if (!resolution) return { ok: false, reason: "No resolution was returned; the conflicts are handed to chat." };
  if (resolution.resolved !== true) return { ok: false, reason: "The resolver was not confident; the conflicts are handed to chat." };
  if (!Array.isArray(resolution.files)) return { ok: false, reason: "The resolution did not include a files array; the conflicts are handed to chat." };
  const want = new Set(conflicts.map((conflict) => conflict.path));
  const seen = new Set<string>();
  for (const file of resolution.files) {
    if (!file || typeof file.path !== "string" || !want.has(file.path)) {
      return { ok: false, reason: "The resolution covered a path that was not in conflict; the conflicts are handed to chat." };
    }
    if (seen.has(file.path)) return { ok: false, reason: `The resolution listed ${JSON.stringify(file.path)} more than once; the conflicts are handed to chat.` };
    seen.add(file.path);
    if (file.confidence !== "high") return { ok: false, reason: `The resolution for ${JSON.stringify(file.path)} was not high confidence; the conflicts are handed to chat.` };
    if (typeof file.reason !== "string" || !file.reason.trim()) return { ok: false, reason: `The resolution for ${JSON.stringify(file.path)} had no reason; the conflicts are handed to chat.` };
    const conflict = conflicts.find((item) => item.path === file.path)!;
    if (file.content === null && conflict.base !== null && (conflict.ours === null || conflict.theirs === null)) continue;
    if (typeof file.content !== "string" || Buffer.byteLength(file.content, "utf8") > MAX_CONTENT_BYTES || file.content.includes("\u0000") || hasConflictMarkers(file.content)) {
      return { ok: false, reason: `The resolved content for ${JSON.stringify(file.path)} is invalid (too large, binary or still contains conflict markers); the conflicts are handed to chat.` };
    }
  }
  if (seen.size !== want.size) {
    return { ok: false, reason: "The resolution did not cover every conflicted file exactly once; the conflicts are handed to chat." };
  }
  return { ok: true, files: resolution.files };
}

async function fingerprintFile(absolute: string): Promise<string> {
  const stat = await fs.lstat(absolute);
  if (stat.isSymbolicLink()) return `symlink:${await fs.readlink(absolute)}`;
  if (!stat.isFile()) return `special:${stat.mode}:${stat.size}:${stat.mtimeMs}`;
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(absolute)) digest.update(chunk);
  return `${stat.mode}:${digest.digest("hex")}`;
}

function isIgnoredRuntimeArtifactPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").toLowerCase();
  return normalized.startsWith(".cmsis-dev/chat-diagnostics/")
    || normalized.includes("/.cmsis-dev/chat-diagnostics/")
    || normalized.startsWith(".cmsis-dev/runs/")
    || normalized.includes("/.cmsis-dev/runs/");
}

export type ExcludeUntrackedPath = (file: string) => boolean;

function includeUntracked(file: string, excludeUntracked?: ExcludeUntrackedPath): boolean {
  return !isIgnoredRuntimeArtifactPath(file) && !excludeUntracked?.(file);
}

interface RebaseChange {
  file: string;
  status: string;
  submodule: boolean;
}

async function readGitChanges(root: string): Promise<RebaseChange[]> {
  const status = await gitWithLiteralPaths(root, [
    "status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"
  ]);
  return status.split("\0").filter(Boolean).map((record) => {
    if (record.startsWith("? ")) {
      return { file: record.slice(2), status: "??", submodule: false };
    }
    if (!record.startsWith("1 ")) throw new Error("Resolve current Git conflicts before using Auto Rebase.");
    const [, code, submodule, headMode, indexMode, , , , ...file] = record.split(" ");
    return { file: file.join(" "), status: code, submodule: submodule.startsWith("S") || headMode === "160000" || indexMode === "160000" };
  });
}

export async function readRebaseChanges(root: string, excludeUntracked?: ExcludeUntrackedPath) {
  return (await readGitChanges(root)).filter(({ file, status }) => status !== "??" || includeUntracked(file, excludeUntracked));
}

async function worktreeFingerprints(root: string, worktreePaths: Iterable<string>) {
  const contents: Record<string, string> = Object.create(null);
  for (const relative of [...worktreePaths].sort()) {
    const absolute = await safeWorktreePath(root, relative);
    if (!absolute) {
      contents[relative] = "\u0000unsafe";
      continue;
    }
    try {
      contents[relative] = await fingerprintFile(absolute);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      contents[relative] = "\u0000missing";
    }
  }
  return contents;
}

export async function snapshotRebaseChanges(root: string, excludeUntracked?: ExcludeUntrackedPath) {
  await assertGitOperationReady(root, "Auto Rebase");
  const branch = (await gitWithLiteralPaths(root, ["branch", "--show-current"])).trim();
  if (!branch) throw new Error("Switch to a local branch before using Auto Rebase.");
  const head = (await tryRunGitCommand(root, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!head) throw new Error("Create an initial commit before using Auto Rebase.");
  const changes: RebaseChange[] = [];
  const excludedUntracked: string[] = [];
  for (const change of await readGitChanges(root)) {
    const { file, status, submodule } = change;
    if (status === "??" && !includeUntracked(file, excludeUntracked)) {
      excludedUntracked.push(file);
      continue;
    }
    if (submodule) {
      throw new Error(`Auto Rebase cannot save changes to submodule ${JSON.stringify(file)}. Handle local changes in that submodule and any pending submodule update in the parent repository, then retry.`);
    }
    if (status === "??" && file.endsWith("/")) {
      throw new Error(`Auto Rebase found a separate Git repository at ${JSON.stringify(file.slice(0, -1))}. Move that checkout outside the parent repository, then retry.`);
    }
    changes.push(change);
  }
  const index = await gitWithLiteralPaths(root, ["ls-files", "--stage", "-z"]);
  const contents = await worktreeFingerprints(root, new Set(changes.map(({ file }) => file)));
  for (const [file, fingerprint] of Object.entries(contents)) {
    if (fingerprint.startsWith("special:") || fingerprint === "\u0000unsafe") {
      throw new Error(`Auto Rebase cannot save ${JSON.stringify(file)} as a file. Move it aside before retrying.`);
    }
  }
  return { snapshot: { branch, head, index, changes, contents }, excludedUntracked };
}

// Full index / worktree / non-ignored-untracked snapshot used both to detect whether a failed
// `apply --index` was byte-for-byte harmless and to detect concurrent edits around the resolver.
export async function snapshotWorktree(root: string, excludeUntracked?: ExcludeUntrackedPath) {
  const head = (await gitWithLiteralPaths(root, ["rev-parse", "HEAD"])).trim();
  const index = await gitWithLiteralPaths(root, ["ls-files", "--stage", "-z"]);
  const branch = await tryRunGitCommand(root, ["symbolic-ref", "--quiet", "HEAD"]);
  const paths = new Set([
    ...index.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1)),
    ...(await gitWithLiteralPaths(root, ["ls-files", "--others", "--exclude-standard", "-z"]))
      .split("\0")
      .filter((entry) => Boolean(entry) && includeUntracked(entry, excludeUntracked))
  ]);
  const contents = await worktreeFingerprints(root, paths);
  return { branch: branch ?? "", head, index, contents };
}

export async function stageConflictResolution(root: string, files: RebaseResolution["files"]): Promise<string | undefined> {
  // Check all target paths before modifying any file.
  const targets: Array<{ absolute: string; path: string; content: string | null }> = [];
  for (const file of files) {
    const absolute = await safeWorktreePath(root, file.path);
    if (!absolute) {
      return `Resolved path ${JSON.stringify(file.path)} is unsafe to write.`;
    }
    try {
      if ((await fs.lstat(absolute)).isSymbolicLink()) {
        return `Resolved path ${JSON.stringify(file.path)} is a symlink.`;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    targets.push({ absolute, path: file.path, content: file.content });
  }

  for (const target of targets) {
    if (target.content === null) await fs.unlink(target.absolute);
    else await fs.writeFile(target.absolute, Buffer.from(target.content, "utf8"));
    await gitWithLiteralPaths(root, ["add", "--", target.path]);
  }
  return undefined;
}
