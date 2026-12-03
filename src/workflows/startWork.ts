import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ActionResult, ActionRunOptions } from "../actionsService";
import { getIssue, listOpenIssues, resolveGitReposFromWorkspace } from "../github";
import { runGitCommand, tryRunGitCommand } from "../localGitCore";
import { assertCommitOperationReady } from "../commitChangesCore";
import { getGitHubToken } from "../secrets";
import type { IssueSummary } from "../types";
import { buildIssueBranchName, buildWorkInstructions, issuePickerItems, parseIssuesInput } from "./startWorkCore";

import { START_WORK_ACTION_ID } from "../actionDefinitions";
import { acquireRepositoryOperation, repositoryKey } from "../repositoryOperation";

export { START_WORK_ACTION_ID };

export interface BranchWorkContextIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  body: string;
}

export interface BranchWorkContext {
  issues: BranchWorkContextIssue[];
  references: string[];
  branch: string;
}

export type StartWorkResult = ActionResult & {
  explainIssueInputs?: Record<string, string | Record<string, string | number>>;
  workInstructions?: string;
  repositoryRootPath?: string;
  workspaceFolderName?: string;
};

interface RepositorySelection {
  rootPath: string;
  workspaceFolderName: string;
  owner?: string;
  repo?: string;
}

interface RemoteBaseSelection {
  remote: string;
  branch: string;
  reason: string;
}

interface StashResult {
  ref: string;
  hash: string;
}

type ResolvedIssue = BranchWorkContextIssue;

interface WorkContextStore {
  version: 1;
  branches: Record<string, BranchWorkContext & { updatedAt: string }>;
}

export async function runStartWork(storagePath: string, options: ActionRunOptions): Promise<StartWorkResult> {
  const releases: Array<() => void> = [];
  const changes: string[] = [];
  let currentRoot: string | undefined;

  try {
    if (!vscode.workspace.isTrusted) {
      throw new Error("Trust this workspace before using Start Work.");
    }

    if (options.presetRunOutputUri || options.reviewedSelection) {
      throw new Error("Start Work does not accept run-output continuation or reviewed commit selections.");
    }

    const checkCancellation = () => {
      if (options.cancellationToken?.isCancellationRequested) {
        throw new vscode.CancellationError();
      }
    };

    checkCancellation();
    const validatedInputs = validateStartWorkInputs(options.inputs);
    const repositories = await resolveGitReposFromWorkspace();
    if (repositories.length === 0) {
      throw new Error("Open a workspace Git repository before using Start Work.");
    }

    const affected = await selectRepositories(repositories, validatedInputs.rootPath, options.cancellationToken);
    if (!affected?.length) {
      return { status: "cancelled", actionId: START_WORK_ACTION_ID };
    }

    const plans: { root: string; branch: string; base: RemoteBaseSelection; stash?: boolean }[] = [];
    for (const { rootPath } of affected) {
      releases.push(acquireRepositoryOperation(rootPath, "Start Work"));
    }
    for (const { rootPath } of affected) {
      checkCancellation();
      currentRoot = rootPath;
      await assertCommitOperationReady(rootPath, "Start Work");
      const branch = await getCurrentBranch(rootPath);
      const base = await resolveRemoteBaseSelection(rootPath, options.cancellationToken);
      if (!base) return { status: "cancelled", actionId: START_WORK_ACTION_ID };
      plans.push({ root: rootPath, branch, base });
    }
    currentRoot = undefined;
    const issueRepository = affected[0];
    const selected = await resolveSelectedIssuesAndReferences(issueRepository, validatedInputs.issues, await getGitHubToken(), options);
    if (!selected) return { status: "cancelled", actionId: START_WORK_ACTION_ID };
    const coordinator = selected.issues[0];
    if (!coordinator) throw new Error("Start Work requires at least one open GitHub issue.");
    const { owner, repo, number } = coordinator;
    const coordinatingCheckout = affected.find((item) => item.owner?.toLowerCase() === owner.toLowerCase() && item.repo?.toLowerCase() === repo.toLowerCase());
    const crossRepository = affected.length > 1 || Boolean(issueRepository.owner && issueRepository.repo && !coordinatingCheckout);
    const suggestion = buildIssueBranchName(selected.issues, crossRepository);
    const branchName = await promptBranchName(affected, suggestion, options.cancellationToken);
    if (!branchName) return { status: "cancelled", actionId: START_WORK_ACTION_ID };

    for (const plan of plans) {
      checkCancellation();
      currentRoot = plan.root;
      if (await hasAnyWorkingTreeChanges(plan.root)) {
        const decision = await vscode.window.showWarningMessage(
          `Start Work detected local changes in ${plan.root}. Stash before creating the branch?`,
          {
            modal: true,
            detail: "Stashing will include untracked files (`git stash push -u`) and will not include ignored files. The stash is retained; Start Work will not pop it automatically."
          },
          "Stash and Continue",
          "Continue Without Stashing"
        );
        checkCancellation();
        if (!decision) {
          return { status: "cancelled", actionId: START_WORK_ACTION_ID };
        }
        plan.stash = decision === "Stash and Continue";
      }
    }
    const prepared = [];
    for (const plan of plans) {
      checkCancellation();
      currentRoot = plan.root;
      const commit = await fetchRemoteBranchTip(plan.root, plan.base.remote, plan.base.branch);
      await assertBranchDoesNotExist(plan.root, branchName);
      prepared.push({ ...plan, commit });
    }
    for (const { root, branch, stash, commit } of prepared) {
      checkCancellation();
      currentRoot = root;
      await assertCommitOperationReady(root, "Start Work");
      await assertCurrentBranch(root, branch);
      if (stash === undefined && await hasAnyWorkingTreeChanges(root)) {
        throw new Error("New local changes appeared during Start Work. Run it again to review them.");
      }
      checkCancellation();
      if (stash) {
        const { ref, hash } = await createStash(root, selected.issues);
        changes.push(`${root}: stash retained at ${ref} (${hash}).`);
      }
      await runGitCommand(root, ["switch", "--create", branchName, "--no-track", commit]);
      changes.push(`${root}: switched to ${branchName}.`);
      try {
        await saveBranchWorkContext(root, { branch: branchName, ...selected });
      } catch (error) {
        changes.push(`${root}: branch context was not saved: ${formatError(error)}`);
      }
    }
    const primary = coordinatingCheckout ?? issueRepository;
    return {
      status: "completed", actionId: START_WORK_ACTION_ID, message: changes.join("\n"),
      explainIssueInputs: { issue: { owner, repo, issueNumber: number } },
      workInstructions: buildWorkInstructions(branchName, selected.issues, selected.references),
      repositoryRootPath: primary.rootPath, workspaceFolderName: primary.workspaceFolderName
    };
  } catch (error) {
    if (!changes.length && (options.cancellationToken?.isCancellationRequested || error instanceof vscode.CancellationError)) {
      return { status: "cancelled", actionId: START_WORK_ACTION_ID };
    }
    return {
      status: "failed",
      actionId: START_WORK_ACTION_ID,
      message: [`${currentRoot ? `${currentRoot}: ` : ""}${formatError(error)}`, ...changes].join("\n")
    };
  } finally {
    for (const release of releases) release();
  }
}

export async function getBranchWorkContext(root: string, branch?: string): Promise<BranchWorkContext | undefined> {
  const contextBranch = branch?.trim() || (await tryGetCurrentBranch(root));
  if (!contextBranch) {
    return undefined;
  }

  const store = await readWorkContextStore(await resolveWorkContextFilePath(root)).catch(() => undefined);
  const entry = store?.branches?.[contextBranch];
  if (!entry) {
    return undefined;
  }

  if (!Array.isArray(entry.issues) || !Array.isArray(entry.references)) {
    return undefined;
  }

  const issues = entry.issues
    .filter((issue): issue is BranchWorkContextIssue => isBranchWorkContextIssue(issue))
    .map((issue) => ({ ...issue }));

  return {
    branch: entry.branch,
    issues,
    references: entry.references.filter((reference): reference is string => typeof reference === "string")
  };
}

function isBranchWorkContextIssue(value: unknown): value is BranchWorkContextIssue {
  if (!value || typeof value !== "object") {
    return false;
  }

  const issue = value as BranchWorkContextIssue;
  return typeof issue.owner === "string"
    && typeof issue.repo === "string"
    && typeof issue.number === "number"
    && typeof issue.title === "string"
    && typeof issue.url === "string"
    && typeof issue.body === "string";
}

function validateStartWorkInputs(inputs: ActionRunOptions["inputs"]): { issues?: string; rootPath?: string } {
  if (!inputs) {
    return {};
  }

  const allowedKeys = new Set(["issues", "rootPath"]);
  for (const key of Object.keys(inputs)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Start Work input '${key}' is not supported. Allowed inputs: issues, rootPath.`);
    }
  }

  const issuesValue = inputs.issues;
  if (issuesValue !== undefined && typeof issuesValue !== "string") {
    throw new Error("Start Work input 'issues' must be a string.");
  }

  const rootPathValue = inputs.rootPath;
  if (rootPathValue !== undefined && typeof rootPathValue !== "string") {
    throw new Error("Start Work input 'rootPath' must be a string.");
  }

  return {
    issues: issuesValue?.trim() ? issuesValue.trim() : undefined,
    rootPath: rootPathValue?.trim() ? normalizePathKey(rootPathValue) : undefined
  };
}

async function selectRepositories(
  repositories: RepositorySelection[],
  rootPath: string | undefined,
  cancellationToken?: vscode.CancellationToken
): Promise<RepositorySelection[] | undefined> {
  if (rootPath) {
    const selected = repositories.find((repository) => repositoryKey(repository.rootPath) === repositoryKey(rootPath));
    if (!selected) {
      throw new Error(`The supplied rootPath '${rootPath}' is not one of the detected workspace repositories.`);
    }
    return [selected];
  }

  if (repositories.length === 1) {
    return repositories;
  }

  return (await vscode.window.showQuickPick(
    repositories.map((repository) => ({
      label: repository.owner && repository.repo ? `${repository.owner}/${repository.repo}` : path.basename(repository.rootPath),
      description: `${repository.workspaceFolderName} | ${repository.rootPath}`,
      detail: repository.owner && repository.repo ? repository.rootPath : "No GitHub remote detected",
      repository
    })),
    { title: "Start Work: affected repositories", placeHolder: "Select every checkout that should get the new branch", canPickMany: true },
    cancellationToken
  ))?.map((pick) => pick.repository);
}

async function resolveSelectedIssuesAndReferences(
  repository: RepositorySelection,
  issuesInput: string | undefined,
  token: string | undefined,
  options: ActionRunOptions
): Promise<{ issues: ResolvedIssue[]; references: string[] } | undefined> {
  if (issuesInput) {
    return resolveManualIssueSelection(repository, issuesInput, token, options.cancellationToken);
  }

  const listable = repository.owner && repository.repo;
  const selectedIssues: ResolvedIssue[] = [];
  let references: string[] = [];

  if (listable) {
    options.onStatus?.("Loading open issues from GitHub");
    let openIssues: IssueSummary[];
    try {
      openIssues = await listOpenIssues(repository.owner as string, repository.repo as string, {
        token,
        signal: createCancellationSignal(options.cancellationToken)
      });
    } catch (error) {
      throw enrichGitHubAuthError(error, token);
    }

    const picks = await vscode.window.showQuickPick(
      issuePickerItems(openIssues),
      {
        title: "Start Work: issue selection",
        placeHolder: `Select open issues from ${repository.owner}/${repository.repo}, or enter references manually (first issue coordinates the work)`,
        canPickMany: true,
        ignoreFocusOut: true
      },
      options.cancellationToken
    );

    if (!picks) {
      return undefined;
    }

    const issuePicks = picks
      .map((pick) => "issue" in pick ? pick.issue : undefined)
      .filter((issue): issue is IssueSummary => Boolean(issue));

    for (const issue of issuePicks) {
      if (issue.state.toLowerCase() !== "open") {
        throw new Error(`Issue ${repository.owner}/${repository.repo}#${issue.number} is not open.`);
      }
      selectedIssues.push(toResolvedIssue(repository.owner as string, repository.repo as string, issue));
    }

    if (picks.some((pick) => "value" in pick)) {
      const manual = await vscode.window.showInputBox(
        {
          title: "Start Work: manual issues and references",
          prompt: "Enter GitHub issue URLs or issue numbers plus optional HTTPS reference URLs (space/comma/newline separated)",
          ignoreFocusOut: true
        },
        options.cancellationToken
      );

      if (manual === undefined) {
        return undefined;
      }

      if (manual.trim()) {
        const resolvedManual = await resolveManualIssueSelection(repository, manual, token, options.cancellationToken);
        selectedIssues.push(...resolvedManual.issues);
        references = resolvedManual.references;
      }
    }
  } else {
    const manual = await vscode.window.showInputBox(
      {
        title: "Start Work: issues and references",
        prompt: "Enter GitHub issue URLs and optional HTTPS reference URLs (space/comma/newline separated)",
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim().length > 0 ? null : "Enter at least one GitHub issue URL")
      },
      options.cancellationToken
    );
    if (!manual) {
      return undefined;
    }

    const resolvedManual = await resolveManualIssueSelection(repository, manual, token, options.cancellationToken);
    selectedIssues.push(...resolvedManual.issues);
    references = resolvedManual.references;
  }

  return {
    issues: dedupeResolvedIssues(selectedIssues),
    references: dedupeReferences(references)
  };
}

async function resolveManualIssueSelection(
  repository: RepositorySelection,
  raw: string,
  token: string | undefined,
  cancellationToken?: vscode.CancellationToken
): Promise<{ issues: ResolvedIssue[]; references: string[] }> {
  const parsed = parseIssuesInput(raw);
  if (parsed.invalid.length > 0) {
    throw new Error(`Invalid issue/reference token(s): ${parsed.invalid.map((tokenValue) => JSON.stringify(tokenValue)).join(", ")}`);
  }

  const resolvedIssues: ResolvedIssue[] = [];
  const signal = createCancellationSignal(cancellationToken);
  for (const tokenEntry of parsed.issues) {
    if (cancellationToken?.isCancellationRequested) {
      throw new vscode.CancellationError();
    }

    const owner = tokenEntry.kind === "issueUrl" ? tokenEntry.owner : repository.owner;
    const repo = tokenEntry.kind === "issueUrl" ? tokenEntry.repo : repository.repo;
    if (!owner || !repo || !tokenEntry.number) {
      throw new Error(`Issue token ${JSON.stringify(tokenEntry.raw)} requires a repository with GitHub owner/repo metadata.`);
    }

    let issue: IssueSummary;
    try {
      issue = await getIssue(owner, repo, tokenEntry.number, { token, signal });
    } catch (error) {
      throw enrichGitHubAuthError(error, token);
    }
    if (issue.state.toLowerCase() !== "open") {
      throw new Error(`Issue ${owner}/${repo}#${tokenEntry.number} is ${issue.state}. Start Work accepts open issues only.`);
    }

    resolvedIssues.push(toResolvedIssue(owner, repo, issue));
  }

  return {
    issues: dedupeResolvedIssues(resolvedIssues),
    references: parsed.references
  };
}

function toResolvedIssue(owner: string, repo: string, issue: IssueSummary): ResolvedIssue {
  return {
    owner,
    repo,
    number: issue.number,
    title: issue.title,
    url: issue.htmlUrl,
    body: issue.body || ""
  };
}

function dedupeResolvedIssues(issues: readonly ResolvedIssue[]): ResolvedIssue[] {
  const unique = new Map<string, ResolvedIssue>();
  for (const issue of issues) {
    const key = `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase();
    if (!unique.has(key)) {
      unique.set(key, issue);
    }
  }
  return Array.from(unique.values());
}

function dedupeReferences(references: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const reference of references) {
    unique.add(reference);
  }
  return Array.from(unique.values());
}

async function resolveRemoteBaseSelection(repoRoot: string, cancellationToken?: vscode.CancellationToken): Promise<RemoteBaseSelection | undefined> {
  const remotesRaw = await runGitCommand(repoRoot, ["remote"]);
  const remotes = remotesRaw.split(/\r?\n/).map((remote) => remote.trim()).filter((remote) => remote.length > 0);
  if (remotes.length === 0) {
    throw new Error("No Git remotes were found. Configure at least one remote before using Start Work.");
  }

  const probes = await Promise.all(remotes.map(async (remote) => {
    const output = await tryRunGitCommand(repoRoot, ["ls-remote", "--symref", remote, "HEAD", "refs/heads/main", "refs/heads/master"]);
    const hasMain = Boolean(output && /^[0-9a-f]+\s+refs\/heads\/main\r?$/m.test(output));
    const hasMaster = Boolean(output && /^[0-9a-f]+\s+refs\/heads\/master\r?$/m.test(output));
    const defaultBranch = output?.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD\r?$/m)?.[1];
    return { remote, hasMain, hasMaster, defaultBranch };
  }));

  const mainCandidates = probes.filter((probe) => probe.hasMain).map((probe) => ({
    remote: probe.remote,
    branch: "main",
    reason: "remote main branch"
  }));

  if (mainCandidates.length === 1) {
    return mainCandidates[0];
  }
  if (mainCandidates.length > 1) {
    return pickRemoteBaseCandidate(mainCandidates, "Select which remote main branch to use", cancellationToken);
  }

  const defaultCandidates = probes
    .filter((probe) => probe.defaultBranch)
    .map((probe) => ({
      remote: probe.remote,
      branch: probe.defaultBranch as string,
      reason: "remote default branch"
    }));

  if (defaultCandidates.length === 1) {
    return defaultCandidates[0];
  }
  if (defaultCandidates.length > 1) {
    return pickRemoteBaseCandidate(defaultCandidates, "Select which remote default branch to use", cancellationToken);
  }

  const masterCandidates = probes.filter((probe) => probe.hasMaster).map((probe) => ({
    remote: probe.remote,
    branch: "master",
    reason: "remote master fallback"
  }));

  if (masterCandidates.length === 1) {
    return masterCandidates[0];
  }
  if (masterCandidates.length > 1) {
    return pickRemoteBaseCandidate(masterCandidates, "Select which remote master branch to use", cancellationToken);
  }

  throw new Error("Could not resolve a remote base branch. Ensure a remote main, default, or master branch exists.");
}

async function pickRemoteBaseCandidate(
  candidates: RemoteBaseSelection[],
  placeHolder: string,
  cancellationToken?: vscode.CancellationToken
): Promise<RemoteBaseSelection | undefined> {
  return (await vscode.window.showQuickPick(
    candidates.map((candidate) => ({
      label: `${candidate.remote}/${candidate.branch}`,
      description: candidate.reason,
      candidate
    })),
    { title: "Start Work: base branch", placeHolder },
    cancellationToken
  ))?.candidate;
}

function enrichGitHubAuthError(error: unknown, token: string | undefined): unknown {
  if (token) {
    return error;
  }
  const message = formatError(error);
  if (/\((?:401|403|404)\)/.test(message)) {
    return new Error(`${message} Configure a CMSIS-Dev GitHub token via 'CMSIS-Dev: Configure Integrations' if the repository is private.`, {
      cause: error instanceof Error ? error : undefined
    });
  }
  return error;
}

async function promptBranchName(repositories: RepositorySelection[], suggestedBranchName: string, cancellationToken?: vscode.CancellationToken): Promise<string | undefined> {
  let value = suggestedBranchName;
  while (true) {
    const selected = await vscode.window.showInputBox(
      {
        title: "Start Work: branch name",
        prompt: `Create this branch in ${repositories.map((item) => item.rootPath).join(", ")}`,
        value,
        ignoreFocusOut: true,
        validateInput: (candidate) => candidate.trim().length === 0 ? "Branch name is required" : null
      },
      cancellationToken
    );

    if (selected === undefined) {
      return undefined;
    }

    const branchName = selected.trim();
    try {
      await runGitCommand(repositories[0].rootPath, ["check-ref-format", "--branch", branchName]);
      for (const { rootPath } of repositories) await assertBranchDoesNotExist(rootPath, branchName);
      return branchName;
    } catch (error) {
      value = branchName;
      await vscode.window.showWarningMessage(`Invalid branch name: ${formatError(error)}`);
    }
  }
}

async function assertBranchDoesNotExist(repoRoot: string, branchName: string): Promise<void> {
  const localExists = await tryRunGitCommand(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
  if (localExists !== undefined) {
    throw new Error(`Branch ${JSON.stringify(branchName)} already exists in ${repoRoot}.`);
  }

  const remotesRaw = await runGitCommand(repoRoot, ["remote"]);
  const remotes = remotesRaw.split(/\r?\n/).map((remote) => remote.trim()).filter((remote) => remote.length > 0);
  for (const remote of remotes) {
    const remoteExists = await tryRunGitCommand(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branchName}`]);
    if (remoteExists !== undefined) {
      throw new Error(`Branch ${JSON.stringify(branchName)} already exists on ${remote} in ${repoRoot}.`);
    }

    const liveRemote = await tryRunGitCommand(repoRoot, ["ls-remote", "--heads", remote, `refs/heads/${branchName}`]);
    if (liveRemote?.trim()) {
      throw new Error(`Branch ${JSON.stringify(branchName)} already exists on ${remote} in ${repoRoot}.`);
    }
  }
}

async function fetchRemoteBranchTip(repoRoot: string, remote: string, branch: string): Promise<string> {
  await runGitCommand(repoRoot, ["fetch", "--prune", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  const commit = (await runGitCommand(repoRoot, ["rev-parse", `refs/remotes/${remote}/${branch}`])).trim();
  if (!commit) {
    throw new Error(`Could not resolve fetched tip for ${remote}/${branch}.`);
  }
  return commit;
}

async function createStash(repoRoot: string, issues: readonly ResolvedIssue[]): Promise<StashResult> {
  const before = (await tryRunGitCommand(repoRoot, ["rev-parse", "--verify", "refs/stash"]))?.trim();
  const issueFragment = issues.slice(0, 3).map((issue) => `${issue.owner}/${issue.repo}#${issue.number}`).join(",");
  try {
    await runGitCommand(repoRoot, ["stash", "push", "-u", "-m", `cmsis-dev start-work ${issueFragment || "context"}`]);
  } catch (error) {
    const message = formatError(error);
    if (!/^Cannot save the untracked files\b/m.test(message)) throw error;

    const details = message.split(/\r?\n/).filter((line) =>
      !/^warning: .*\b(?:CRLF will be replaced by LF|LF will be replaced by CRLF)\b/.test(line)
      && !/^Cannot save the untracked files\b/.test(line)
    );
    throw new Error([
      "Git could not stash the untracked files.",
      ...details,
      "If the offending path is generated output, add it to the local Git exclude file (usually .git/info/exclude) and retry."
    ].join("\n"), { cause: error });
  }
  const after = (await tryRunGitCommand(repoRoot, ["rev-parse", "--verify", "refs/stash"]))?.trim();

  if (!after || after === before) {
    throw new Error("Stash was requested, but no new stash entry was created.");
  }

  return {
    ref: "stash@{0}",
    hash: after
  };
}

async function hasAnyWorkingTreeChanges(repoRoot: string): Promise<boolean> {
  const status = await runGitCommand(repoRoot, ["status", "--porcelain=v1", "--untracked-files=all"]);
  return status.trim().length > 0;
}

async function getCurrentBranch(repoRoot: string): Promise<string> {
  const branch = (await runGitCommand(repoRoot, ["branch", "--show-current"])).trim();
  if (!branch) {
    throw new Error("Start Work requires a checked-out branch (detached HEAD is not supported).");
  }
  return branch;
}

async function tryGetCurrentBranch(repoRoot: string): Promise<string | undefined> {
  const branch = (await tryRunGitCommand(repoRoot, ["branch", "--show-current"]))?.trim();
  return branch || undefined;
}

async function assertCurrentBranch(repoRoot: string, expectedBranch: string): Promise<void> {
  const current = await getCurrentBranch(repoRoot);
  if (current !== expectedBranch) {
    throw new Error(`Repository branch changed from ${JSON.stringify(expectedBranch)} to ${JSON.stringify(current)} before Start Work could proceed.`);
  }
}

function normalizePathKey(value: string): string {
  return path.normalize(value).replace(/[\\/]+/g, path.sep);
}

async function readWorkContextStore(contextPath: string): Promise<WorkContextStore | undefined> {
  try {
    const raw = await fs.readFile(contextPath, "utf8");
    const parsed = JSON.parse(raw) as WorkContextStore;
    if (parsed?.version !== 1 || typeof parsed?.branches !== "object" || !parsed.branches) {
      return undefined;
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function saveBranchWorkContext(repoRoot: string, context: BranchWorkContext): Promise<void> {
  const contextPath = await resolveWorkContextFilePath(repoRoot);
  const existing = await readWorkContextStore(contextPath);
  const branches = { ...existing?.branches, [context.branch]: { ...context, updatedAt: new Date().toISOString() } };
  await fs.mkdir(path.dirname(contextPath), { recursive: true });
  const temporary = `${contextPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: 1, branches }, null, 2), { flag: "wx" });
    await fs.rename(temporary, contextPath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function resolveWorkContextFilePath(repoRoot: string): Promise<string> {
  const raw = (await runGitCommand(repoRoot, ["rev-parse", "--git-path", "cmsis-dev/work-context.json"])).trim();
  return path.isAbsolute(raw) ? normalizePathKey(raw) : normalizePathKey(path.resolve(repoRoot, raw));
}

function createCancellationSignal(cancellationToken?: vscode.CancellationToken): AbortSignal | undefined {
  if (!cancellationToken) {
    return undefined;
  }

  const controller = new AbortController();
  if (cancellationToken.isCancellationRequested) {
    controller.abort();
    return controller.signal;
  }

  const subscribe = (cancellationToken as Partial<vscode.CancellationToken>).onCancellationRequested;
  if (typeof subscribe !== "function") {
    return controller.signal;
  }

  const subscription = subscribe.call(cancellationToken, () => controller.abort());
  controller.signal.addEventListener("abort", () => subscription.dispose(), { once: true });
  return controller.signal;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
