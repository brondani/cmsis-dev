import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { assertGitOperationReady, pendingGitOperation, rebaseMarkers, runGitCommand, tryRunGitCommand } from "./localGitCore";

import {
  analyzeConflicts, gitWithLiteralPaths as git, readRebaseChanges, unmergedEntries,
  snapshotWorktree, stageConflictResolution, validateResolution, type ExcludeUntrackedPath, type RebaseConflict, type RebaseResolution
} from "./gitConflicts";
export type { RebaseConflict, RebaseResolution } from "./gitConflicts";

export interface RebaseResult {
  status: "completed" | "needs-attention";
  branch: string;
  originalHead: string;
  upstreamHead: string;
  upstreamBranch: string;
  backupRef: string;
  conflicts: string[];
  reason?: string;
}

export interface RunAutoRebaseContext {
  branch: string;
  originalHead: string;
  upstreamHead: string;
  upstreamBranch: string;
  backupRef: string;
  [key: string]: string;
}

export interface RunAutoRebaseOptions {
  resolveConflicts: (conflicts: RebaseConflict[], context: RunAutoRebaseContext) => Promise<RebaseResolution | undefined>;
  beforeWrite?: () => void;
  onStatus?: (message: string) => void;
  isCancellationRequested?: () => boolean;
  excludeUntracked?: ExcludeUntrackedPath;
}

const MAX_ROUNDS = 200;

// Keep rebase non-interactive without autostash, unrelated ref updates or rerere recording.
const REBASE_CONFIG = [
  "-c", "core.editor=true",
  "-c", "sequence.editor=true",
  "-c", "rebase.autoStash=false",
  "-c", "rebase.updateRefs=false",
  "-c", "rebase.missingCommitsCheck=ignore",
  "-c", "rerere.enabled=false",
  "-c", "rerere.autoupdate=false",
  "-c", "commit.gpgSign=false",
  "-c", "merge.conflictStyle=merge"
];
const REBASE_ENV = { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" } as const;

async function rebaseIdentity(root: string): Promise<string> {
  const dir = (await git(root, ["rev-parse", "--git-path", "rebase-merge"])).trim();
  const absolute = path.resolve(root, dir);
  const parts: string[] = [];
  for (const name of ["onto", "head-name", "orig-head", "done", "stopped-sha", "end", "msgnum", "git-rebase-todo"]) {
    try {
      parts.push(`${name}:${await fs.readFile(path.join(absolute, name), "utf8")}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return parts.join("\u0001");
}

async function snapshotRebaseState(root: string, excludeUntracked?: ExcludeUntrackedPath) {
  return { ...await snapshotWorktree(root, excludeUntracked), identity: await rebaseIdentity(root) };
}

async function assertUntrackedFilesSafe(root: string, originalHead: string, upstreamHead: string): Promise<void> {
  // Git can overwrite ignored files both when checking out the new base and when replaying a commit.
  const untracked = (await git(root, ["ls-files", "--others", "-z"])).split("\0").filter(Boolean);
  if (!untracked.length) return;
  const [checkout, replay, ignoreCase] = await Promise.all([
    git(root, ["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", originalHead, upstreamHead]),
    git(root, ["log", "--format=", "--name-only", "--diff-filter=A", "--no-renames", "--diff-merges=first-parent", "-z", `${upstreamHead}..${originalHead}`]),
    tryRunGitCommand(root, ["config", "--bool", "core.ignoreCase"])
  ]);
  const normalize = (file: string) => ignoreCase?.trim() === "true" ? file.toLowerCase() : file;
  const files = new Set(untracked.map((file) => normalize(file.replace(/\/$/, ""))));
  const directories = new Set<string>();
  for (const file of files) {
    for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent)) {
      directories.add(parent);
    }
  }
  for (const file of [...checkout.split("\0"), ...replay.split("\0")].filter(Boolean)) {
    const target = normalize(file);
    if (directories.has(target) || files.has(target) || hasUntrackedAncestor(target)) {
      throw new Error(`Auto Rebase could overwrite untracked work at ${JSON.stringify(file)}. Move the affected local files aside before retrying.`);
    }
  }

  function hasUntrackedAncestor(file: string): boolean {
    for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent)) {
      if (files.has(parent)) return true;
    }
    return false;
  }
}

interface RebaseStep {
  ok: boolean;
  error?: string;
}

async function runRebaseStep(root: string, args: string[]): Promise<RebaseStep> {
  try {
    await runGitCommand(root, ["--literal-pathspecs", ...REBASE_CONFIG, ...args], { env: { ...REBASE_ENV } });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function createBackup(root: string, branch: string, originalHead: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const ref = `refs/cmsis-dev/auto-rebase/${branch}-${Date.now()}-${randomBytes(6).toString("hex")}`;
    if ((await tryRunGitCommand(root, ["rev-parse", "--verify", "--quiet", ref])) !== undefined) continue;
    await runGitCommand(root, ["update-ref", ref, originalHead]);
    return ref;
  }
  throw new Error("Could not create a unique Auto Rebase backup ref.");
}

export async function runAutoRebase(rootPath: string, remote: string, options: RunAutoRebaseOptions): Promise<RebaseResult> {
  const status = (message: string): void => options.onStatus?.(message);
  const cancelled = (): boolean => options.isCancellationRequested?.() === true;

  if ((await tryRunGitCommand(rootPath, ["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") {
    throw new Error(`'${rootPath}' is not a Git working tree.`);
  }
  const branch = (await git(rootPath, ["branch", "--show-current"])).trim();
  if (!branch) throw new Error("Auto Rebase requires an active local branch, not a detached HEAD.");
  const originalHead = (await tryRunGitCommand(rootPath, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!originalHead) throw new Error("Auto Rebase requires a branch with at least one commit.");

  // Reject in-progress merges/rebases/cherry-picks and unresolved conflicts before touching anything.
  await assertGitOperationReady(rootPath, "Auto Rebase");

  const remotes = (await git(rootPath, ["remote"])).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!remotes.includes(remote)) {
    throw new Error(`'${remote}' is not a configured Git remote (configured: ${remotes.join(", ") || "none"}).`);
  }

  const dirty = await readRebaseChanges(rootPath, options.excludeUntracked);
  if (dirty.length) {
    throw new Error("Auto Rebase requires a fully clean working tree (commit, stash or discard changes first).");
  }

  if (cancelled()) throw new Error("Auto Rebase was cancelled before any changes were made.");

  const beforeFetch = await snapshotWorktree(rootPath, options.excludeUntracked);
  status(`Resolving ${remote}'s default branch`);
  let remoteRefs: string;
  try {
    remoteRefs = await runGitCommand(rootPath, ["ls-remote", "--symref", remote, "HEAD", "refs/heads/main", "refs/heads/master"]);
  } catch (error) {
    throw new Error(`Could not resolve the default branch of '${remote}'. ${error instanceof Error ? error.message : String(error)}`);
  }
  const upstreamBranch = remoteRefs.match(/^ref: refs\/heads\/([^\s]+)\s+HEAD\r?$/m)?.[1]
    ?? ["main", "master"].find((candidate) => new RegExp(`^[0-9a-f]+\\s+refs/heads/${candidate}\\r?$`, "m").test(remoteRefs));
  if (!upstreamBranch || (await tryRunGitCommand(rootPath, ["check-ref-format", `refs/heads/${upstreamBranch}`])) === undefined) {
    throw new Error(`Could not determine the default branch of '${remote}': remote HEAD is not advertised and neither main nor master exists. Configure the remote's default branch before retrying Auto Rebase.`);
  }
  if (cancelled()) throw new Error("Auto Rebase was cancelled before any changes were made.");
  status(`Fetching ${remote}/${upstreamBranch}`);
  try {
    await runGitCommand(rootPath, ["fetch", "--no-tags", remote, `+refs/heads/${upstreamBranch}:refs/remotes/${remote}/${upstreamBranch}`], { env: { ...REBASE_ENV } });
  } catch (error) {
    throw new Error(`Could not fetch refs/heads/${upstreamBranch} from '${remote}'. ${error instanceof Error ? error.message : String(error)}`);
  }
  const upstreamHead = (await tryRunGitCommand(rootPath, ["rev-parse", "--verify", `refs/remotes/${remote}/${upstreamBranch}^{commit}`]))?.trim();
  if (!upstreamHead) throw new Error(`Fetch from '${remote}' did not produce a ${upstreamBranch} commit to rebase onto.`);
  if (JSON.stringify(beforeFetch) !== JSON.stringify(await snapshotWorktree(rootPath, options.excludeUntracked))) {
    throw new Error("The repository changed during fetch. Inspect Git state before retrying Auto Rebase.");
  }
  await assertGitOperationReady(rootPath, "Auto Rebase");

  // Already contains the fetched upstream: nothing to rewrite.
  if (upstreamHead === originalHead || (await tryRunGitCommand(rootPath, ["merge-base", "--is-ancestor", upstreamHead, originalHead])) !== undefined) {
    status(`Already up to date with ${remote}/${upstreamBranch}.`);
    return { status: "completed", branch, originalHead, upstreamHead, upstreamBranch, backupRef: "", conflicts: [] };
  }

  await assertUntrackedFilesSafe(rootPath, originalHead, upstreamHead);
  if (cancelled()) throw new Error("Auto Rebase was cancelled before any changes were made.");

  options.beforeWrite?.();
  const backupRef = await createBackup(rootPath, branch, originalHead);
  const context: RunAutoRebaseContext = { branch, originalHead, upstreamHead, upstreamBranch, backupRef };
  const needsAttention = (reason: string, conflicts: string[]): RebaseResult => ({
    status: "needs-attention",
    branch,
    originalHead,
    upstreamHead,
    upstreamBranch,
    backupRef,
    conflicts,
    reason
  });

  status(`Starting rebase onto ${remote}/${upstreamBranch}.`);
  let step = await runRebaseStep(rootPath, ["rebase", "--rebase-merges", "--reapply-cherry-picks", "--keep-empty", "--empty=keep", upstreamHead]);
  const resolvedPaths: string[] = [];
  let rounds = 0;
  const continuedStates = new Set<string>();

  while (true) {
    if (!(await pendingGitOperation(rootPath, rebaseMarkers))) {
      if (step.ok) {
        status("Rebase completed.");
        return { status: "completed", branch, originalHead, upstreamHead, upstreamBranch, backupRef, conflicts: [...new Set(resolvedPaths)] };
      }
      // Git failed with no rebase in progress: the branch was not left mid-rewrite.
      const head = (await tryRunGitCommand(rootPath, ["rev-parse", "HEAD"]))?.trim();
      throw new Error(
        `Auto Rebase could not ${resolvedPaths.length ? "continue" : "start"} and no rebase is in progress. ` +
        `HEAD is ${head ?? "unknown"}; the original HEAD ${originalHead} is saved at ${backupRef}. ${step.error ?? ""}`.trim()
      );
    }

    if (rounds >= MAX_ROUNDS) {
      return needsAttention(`Auto Rebase stopped after ${rounds} rounds; the rebase is still in progress. Resolve it manually or restore ${backupRef}.`, []);
    }

    const before = await snapshotRebaseState(rootPath, options.excludeUntracked);
    const unmerged = unmergedEntries(before.index);
    if (unmerged.size === 0) {
      if (cancelled()) return needsAttention("Auto Rebase was cancelled with a rebase still pending.", []);
      const state = JSON.stringify(before);
      if (continuedStates.has(state)) return needsAttention(`Git could not continue the rebase: ${step.error ?? "no progress"}`, []);
      continuedStates.add(state);
      status("Continuing rebase");
      step = await runRebaseStep(rootPath, ["rebase", "--continue"]);
      rounds++;
      continue;
    }

    const analysis = await analyzeConflicts(rootPath, unmerged);
    const conflictPaths = [...unmerged.keys()].sort();
    if (!analysis.ok) {
      return needsAttention(analysis.reason, conflictPaths);
    }
    const conflicts = analysis.conflicts;
    status(`Resolving ${conflicts.length} conflict(s).`);

    if (cancelled()) {
      return needsAttention(`Auto Rebase was cancelled; the rebase is in progress with ${conflicts.length} unresolved conflict(s). Resolve it manually or restore ${backupRef}.`, conflictPaths);
    }

    const resolution = await options.resolveConflicts(conflicts, context);

    const validation = validateResolution(resolution, conflicts);
    if (!validation.ok) {
      return needsAttention(validation.reason, conflictPaths);
    }

    // Revalidate: if the user edited the index or working files during resolution, do not overwrite them.
    const after = await snapshotRebaseState(rootPath, options.excludeUntracked);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      return needsAttention(`The repository changed while conflicts were being resolved; the rebase is in progress. Resolve it manually or restore ${backupRef}.`, conflictPaths);
    }

    if (cancelled()) {
      return needsAttention(`Auto Rebase was cancelled before writing; the rebase is in progress with unresolved conflict(s). Resolve it manually or restore ${backupRef}.`, conflictPaths);
    }

    const pathError = await stageConflictResolution(rootPath, validation.files);
    if (pathError) return needsAttention(pathError, conflictPaths);

    if ((await git(rootPath, ["ls-files", "--unmerged", "-z"])).length) {
      return needsAttention(`Conflicts remain staged after applying the resolution; the rebase is in progress. Resolve it manually or restore ${backupRef}.`, conflictPaths);
    }

    for (const conflict of conflicts) resolvedPaths.push(conflict.path);
    status("Continuing the rebase.");
    step = await runRebaseStep(rootPath, ["rebase", "--continue"]);
    rounds++;
  }
}
