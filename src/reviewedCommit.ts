import { isSensitiveRepositoryPath, omittedSensitiveContent } from "./reviewPaths";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGitCommand, tryRunGitCommand } from "./localGitCore";
import { validateCommitSubject } from "./commitChangesCore";
import { assertReviewedSelection, ReviewedSelection } from "./reviewChanges";

export async function describeReviewedSelection(selection: ReviewedSelection): Promise<string> {
  await assertReviewedSelection(selection.rootPath, selection);
  const visible = selection.files.filter((file) => !isSensitiveRepositoryPath(file));
  const diff = visible.length ? await runGitCommand(selection.rootPath, [
    "--literal-pathspecs", "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", selection.head, "--", ...visible
  ]) : "";
  return visible.length === selection.files.length ? diff : `${diff}\n${omittedSensitiveContent}`.trim();
}

export async function commitReviewedSelection(selection: ReviewedSelection, subject: string, beforeWrite: () => void): Promise<{hash: string; branch: string; warning?: string}> {
  const invalid = validateCommitSubject(subject);
  if (invalid) throw new Error(invalid);
  const root = selection.rootPath;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cmsis-dev-reviewed-index-"));
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    await assertReviewedSelection(root, selection);
    await runGitCommand(root, ["read-tree", selection.head], { env });
    const selected = new Set(selection.files);
    const entries = selection.index.split("\0").filter(Boolean);
    const indexed = new Set(entries.map((record) => record.slice(record.indexOf("\t") + 1)));
    const deletions = selection.files.filter((file) => !indexed.has(file)).map((file) => `0 ${"0".repeat(selection.head.length)}\t${file}\0`).join("");
    if (entries.some((record) => !selected.has(record.slice(record.indexOf("\t") + 1)))) throw new Error("The reviewed index contains unselected paths.");
    await runGitCommand(root, ["update-index", "-z", "--index-info"], { env, input: deletions + entries.map((record) => `${record}\0`).join("") });
    const reviewedTree = (await runGitCommand(root, ["write-tree"], { env })).trim();
    await assertReviewedSelection(root, selection);
    beforeWrite();
    try {
      // A private index commits reviewed blobs, not later unstaged edits; the user's index is untouched.
      await runGitCommand(root, ["commit", "-m", subject.trim()], { env });
    } catch (error) {
      const head = (await tryRunGitCommand(root, ["rev-parse", "HEAD"]))?.trim();
      throw new Error(`Commit failed${head && head !== selection.head ? ` after HEAD changed to ${head}; inspect the repository before retrying` : "; reviewed files remain staged"}. ${error instanceof Error ? error.message : String(error)}`);
    }
    const hash = (await runGitCommand(root, ["rev-parse", `refs/heads/${selection.branch}`])).trim();
    const committedTree = (await runGitCommand(root, ["rev-parse", `${hash}^{tree}`])).trim();
    return {
      hash, branch: selection.branch,
      warning: committedTree === reviewedTree ? undefined : "Git hooks changed the committed tree from the reviewed contents. The local commit exists; review it again before pushing. The original index and working tree were not reset."
    };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
