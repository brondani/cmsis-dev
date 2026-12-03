import { pendingGitOperation, runGitCommand, tryRunGitCommand } from "./localGitCore";
import {
  analyzeConflicts, gitWithLiteralPaths as git, readRebaseChanges, unmergedEntries,
  snapshotWorktree, stageConflictResolution, validateResolution, type ExcludeUntrackedPath, type RebaseConflict, type RebaseResolution
} from "./gitConflicts";

// Context handed to the resolver while restoring the retained stash. ours = the rebased branch
// (stage 2, "Updated upstream"); theirs = the stashed local work (stage 3, "Stashed changes").
export interface StashRestoreContext {
  phase: "stash";
  branch: string;
  originalHead: string;
  upstreamHead: string;
  backupRef: string;
  stashHash: string;
}

export interface RestoreRebaseStashOptions {
  resolveConflicts: (conflicts: RebaseConflict[], context: StashRestoreContext) => Promise<RebaseResolution | undefined>;
  branch: string;
  originalHead: string;
  upstreamHead: string;
  backupRef: string;
  expectedHead?: string;
  isCancellationRequested?: () => boolean;
  onStatus?: (message: string) => void;
  excludeUntracked?: ExcludeUntrackedPath;
}

export interface StashRestoreResult {
  status: "completed" | "needs-attention";
  restored: boolean;
  indexPreserved: boolean;
  conflicts: string[];
  reason: string;
}

// Keep stash apply deterministic: never sign, never record rerere, standard conflict markers.
const STASH_CONFIG = [
  "-c", "core.editor=true",
  "-c", "rerere.enabled=false",
  "-c", "rerere.autoupdate=false",
  "-c", "commit.gpgSign=false",
  "-c", "merge.conflictStyle=merge"
];

async function hasUnmerged(root: string): Promise<boolean> {
  return (await git(root, ["ls-files", "--unmerged", "-z"])).length > 0;
}

interface StashStep {
  ok: boolean;
  error?: string;
}

async function runStashStep(root: string, args: string[]): Promise<StashStep> {
  try {
    await runGitCommand(root, ["--literal-pathspecs", ...STASH_CONFIG, ...args]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function restoreRebaseStash(
  root: string,
  stashHash: string,
  options: RestoreRebaseStashOptions
): Promise<StashRestoreResult> {
  const status = (message: string): void => options.onStatus?.(message);
  const cancelled = (): boolean => options.isCancellationRequested?.() === true;
  const context: StashRestoreContext = {
    phase: "stash",
    branch: options.branch,
    originalHead: options.originalHead,
    upstreamHead: options.upstreamHead,
    backupRef: options.backupRef,
    stashHash
  };
  const attention = (reason: string, over: Partial<StashRestoreResult> = {}): StashRestoreResult => ({
    status: "needs-attention",
    restored: false,
    indexPreserved: false,
    conflicts: [],
    reason,
    ...over
  });

  if ((await tryRunGitCommand(root, ["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") {
    throw new Error(`'${root}' is not a Git working tree.`);
  }

  // The stash is only ever applied, never dropped or popped, so the recovery stash is always retained.
  if (typeof stashHash !== "string" || !/^[0-9a-fA-F]{7,64}$/.test(stashHash.trim())) {
    return attention("The retained stash hash is not a valid object name; the stash was left untouched.");
  }
  const resolvedStash = (await tryRunGitCommand(root, ["rev-parse", "--verify", "--quiet", `${stashHash.trim()}^{commit}`]))?.trim();
  if (!resolvedStash) {
    return attention(`The retained stash ${stashHash} could not be found; it was left untouched for manual recovery.`);
  }

  const branch = (await git(root, ["branch", "--show-current"])).trim();
  if (!branch) {
    return attention("The repository is in detached HEAD; the retained stash was left untouched.");
  }
  if (branch !== options.branch) {
    return attention(`HEAD is on '${branch}', not the expected '${options.branch}'; the retained stash was left untouched.`);
  }
  const startHead = (await tryRunGitCommand(root, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!startHead) {
    return attention("The branch has no commit to restore the stash onto; the stash was left untouched.");
  }
  if (options.expectedHead && startHead !== options.expectedHead) {
    return attention("HEAD changed before recovery; the retained stash was left untouched.");
  }

  // Refuse to apply while any Git operation is pending or conflicts are outstanding.
  const marker = await pendingGitOperation(root);
  if (marker) return attention(`A Git operation (${marker}) is still in progress; the retained stash was left untouched. Finish it and retry.`);
  if (await hasUnmerged(root)) {
    return attention("Unresolved Git conflicts are already present; the retained stash was left untouched.");
  }

  // Refuse to apply onto an unexpectedly dirty tree so the stash never overwrites live changes.
  status("Restoring your stashed changes with their staged and unstaged distinction.");
  const dirtyEntries = await readRebaseChanges(root, options.excludeUntracked);
  if (dirtyEntries.length) {
    return attention("The working tree is unexpectedly dirty; the retained stash was left untouched to avoid overwriting changes.");
  }

  if (cancelled()) {
    return attention("Stash restoration was cancelled before any changes were made.");
  }

  const preApply = await snapshotWorktree(root, options.excludeUntracked);
  if (preApply.head !== startHead || preApply.branch.trim() !== `refs/heads/${branch}`) {
    return attention("The branch or HEAD changed before restoration; the retained stash was left untouched.");
  }
  const indexed = await runStashStep(root, ["stash", "apply", "--index", resolvedStash]);
  if (indexed.ok) {
    if (await hasUnmerged(root)) {
      return attention("The stash applied but left unexpected unresolved entries; resolve them manually. The retained stash is intact.");
    }
    status("Stash restored with its original staged and unstaged layout.");
    return { status: "completed", restored: true, indexPreserved: true, conflicts: [], reason: "" };
  }

  const postApply = await snapshotWorktree(root, options.excludeUntracked);
  const unchanged = JSON.stringify(preApply) === JSON.stringify(postApply);

  if (unchanged) {
    // `apply --index` failed without touching anything (conflicts in index). Safe to retry without --index.
    if (cancelled()) {
      return attention("Stash restoration was cancelled before any changes were made.");
    }
    status("Restoring your stashed changes without preserving the staged/unstaged split.");
    const plain = await runStashStep(root, ["stash", "apply", resolvedStash]);
    if (plain.ok) {
      if (await hasUnmerged(root)) {
        return attention("The stash applied but left unexpected unresolved entries; resolve them manually. The retained stash is intact.", { indexPreserved: false });
      }
      status("Stash restored; the original staged/unstaged split could not be preserved. Inspect the index before committing.");
      return { status: "completed", restored: true, indexPreserved: false, conflicts: [], reason: "" };
    }
    if (!(await hasUnmerged(root))) {
      const afterPlain = await snapshotWorktree(root, options.excludeUntracked);
      const stateDescription = JSON.stringify(preApply) === JSON.stringify(afterPlain)
        ? "the working tree is unchanged"
        : "the working tree or index is partly changed; do not reapply the stash over the restored changes";
      return attention(`The retained stash could not be fully applied and ${stateDescription}. Resolve it manually. The retained stash is intact. ${plain.error ?? ""}`.trim());
    }
    // Plain apply produced conflicts; try to resolve them.
    return resolveStashConflicts(root, context, options, status, cancelled);
  }

  // `apply --index` changed the tree. We never retry or roll back; resolve any conflicts it left.
  if (!(await hasUnmerged(root))) {
    return attention(
      `Restoring the stash left the working tree partly changed without clear conflicts; resolve it manually. The retained stash is intact. ${indexed.error ?? ""}`.trim()
    );
  }
  return resolveStashConflicts(root, context, options, status, cancelled);
}

// Resolve supported text conflicts the stash apply left in a single pass (a stash apply is one
// merge, so there is no sequence to continue). Unsupported, invalid, concurrent or cancelled cases
// leave the actual persistent state in place and report needs-attention.
async function resolveStashConflicts(
  root: string,
  context: StashRestoreContext,
  options: RestoreRebaseStashOptions,
  status: (message: string) => void,
  cancelled: () => boolean
): Promise<StashRestoreResult> {
  const attention = (reason: string, conflicts: string[]): StashRestoreResult => ({
    status: "needs-attention",
    restored: false,
    indexPreserved: false,
    conflicts,
    reason
  });

  const before = await snapshotWorktree(root, options.excludeUntracked);
  const unmerged = unmergedEntries(before.index);
  if (!unmerged.size) return attention("The stash conflicts changed before resolution. Inspect the working tree.", []);
  const conflictPaths = [...unmerged.keys()].sort();
  const analysis = await analyzeConflicts(root, unmerged);
  if (!analysis.ok) {
    return attention(analysis.reason, conflictPaths);
  }
  const conflicts = analysis.conflicts;
  status(`Resolving ${conflicts.length} stash conflict(s).`);

  if (cancelled()) {
    return attention(`Stash restoration was cancelled with ${conflicts.length} unresolved conflict(s) left in the working tree. Resolve them manually.`, conflictPaths);
  }

  const resolution = await options.resolveConflicts(conflicts, context);

  const validation = validateResolution(resolution, conflicts);
  if (!validation.ok) {
    return attention(validation.reason, conflictPaths);
  }

  // If the index or working files changed while conflicts were resolved, do not overwrite them.
  const after = await snapshotWorktree(root, options.excludeUntracked);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    return attention("The repository changed while the stash conflicts were being resolved; resolve them manually.", conflictPaths);
  }

  if (cancelled()) {
    return attention("Stash restoration was cancelled before writing; the conflicts are left in the working tree. Resolve them manually.", conflictPaths);
  }

  const pathError = await stageConflictResolution(root, validation.files);
  if (pathError) return attention(pathError, conflictPaths);

  if (await hasUnmerged(root)) {
    return attention("Conflicts remain after applying the resolution; resolve them manually. The retained stash is intact.", conflictPaths);
  }

  status("Stash conflicts resolved; the staged/unstaged split could not be preserved.");
  return { status: "completed", restored: true, indexPreserved: false, conflicts: conflictPaths, reason: "" };
}
