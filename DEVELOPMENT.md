# CMSIS-Dev Development

This file collects information for contributors, workflow authors, and maintainers. End-user usage is documented in [README.md](README.md).

## Project structure

- `src/extension.ts`: VS Code extension entry point and command registration.
- `src/actionsProvider.ts`: grouped CMSIS-Dev Actions view.
- `src/actionDefinitions.ts` and `src/commitActionDefinition.ts`: built-in and guarded interactive Action definitions.
- `src/runsProvider.ts`: generated run output view and actions.
- `src/requestDiagnostics.ts`: retained proxy request grouping and usage metadata.
- `src/chatDiagnosticsProvider.ts`: chat diagnostics tree view.
- `src/chatDiagnosticsTrace.ts` and `src/chatDiagnosticsTracePanel.ts`: session trace calculations and webview.
- `src/workflowsProvider.ts`: effective workflow file view.
- `src/workflowCore.ts`: prompt rendering and follow-up normalization.
- `src/workflowConfig.ts`: workflow file loading, normalization, and installed/workspace merge behavior.
- `src/workflowContextCore.ts`: VS Code-free placeholder projection and formatting.
- `src/githubCore.ts` and `src/github.ts`: GitHub API helpers and workspace repository discovery.
- `src/localGitCore.ts`: VS Code-free local git helpers.
- `src/reviewContext.ts` and `src/reviewChanges.ts`: bounded repository review evidence, staged-review preparation, and commit-review collection.
- `src/commitChangesCore.ts`, `src/reviewedCommit.ts`, and `src/workflows/commitChanges.ts`: snapshot-verified interactive and reviewed local commits.
- `src/autoRebaseCore.ts`, `src/stashRestoreCore.ts`, and `src/workflows/autoRebase.ts`: guarded rebase, conflict resolution, and retained stash restoration.
- `src/workflows/startWork.ts` and `src/workflows/startWorkCore.ts`: issue-driven branch creation and work-context persistence.
- `src/workflows/audioTranscription.ts`, `src/workflows/mediaTools.ts`, and `src/workflows/transcriptionUsage.ts`: media chunking, diarized transcription, and summary generation.
- [src/actionsService.ts](src/actionsService.ts): invocation-scoped workflow/transcription dispatch and shared UI orchestration.
- [src/actionChat.ts](src/actionChat.ts), [src/actionsTool.ts](src/actionsTool.ts), and [src/actionConversation.ts](src/actionConversation.ts) handle ordinary launches, tool calls, and continuations. [src/actionsMcp.ts](src/actionsMcp.ts) exposes the same tool to a configured local Codex client.
- [src/workflowSchema.ts](src/workflowSchema.ts) and `src/workflowDiagnostics.ts`: shared workflow/input validation schemas and editor YAML diagnostics.
- [src/runOutputChat.ts](src/runOutputChat.ts): submit generated plans, saved reviews, and pending rebases to standard Agent Chat.
- [src/secrets.ts](src/secrets.ts): stable credential keys, legacy migration, environment initialization, and explicit credential management.
- `test/`: Node regression tests, including mocked VS Code and Actions/tool coverage.
- `docs/architecture.md`: architecture and design notes.
- `scripts/`: build, fixture, and VSIX packaging helpers.

## Build and run

Use a Node.js and npm version supported by the installed VS Code extension tooling. On a fresh clone, install locked dependencies, build clean extension output, then run the tests:

```powershell
npm ci
npm run build:dev
npm run smoke
```

Open the repository folder in VS Code and press `F5` to launch the Extension Development Host. The checked-in launch configuration runs `build:dev` first. Breakpoints in `src/` map to compiled JavaScript through source maps. Set the provider key in the development host to exercise proxy requests; automated tests mock model and GitHub requests and require no secrets or external writes.

After reinstalling a local VSIX, run **Developer: Reload Window** in the window where you use the Actions. Replacing files on disk does not reload modules already in that extension host.

Choose **Test CMSIS-Dev Actions** in Run and Debug to activate the extension in a VS Code test host, check its registered commands, and invoke `cmsisDevActions` for the bundled catalog. This integration test uses the test fixture folder and requires no GitHub or model account.

Useful scripts:

- `npm run compile`: compile the VS Code extension TypeScript project.
- `npm run watch`: compile the extension in watch mode.
- `npm run build:dev`: remove stale generated output, then compile the extension.
- `npm run smoke`: run the Node regression tests.
- `npm run package:vsix`: package a VSIX using `scripts/package-vsix.js` and the clean extension build.

After a clean `npm run build:dev`, the test runner can also be invoked directly:

```powershell
node --test test\*.test.cjs
```

Tests that import compiled modules must run after the build. Focus coverage on catalog discovery, workspace precedence, supplied-input validation, prompt/context rendering, saved-run continuation, cancellation/concurrency, SCM population, persistence, and transcription compatibility. Inspect **Chat Diagnostics** in the Extension Development Host for proxy UI behavior. The checked-in `.vscodeignore` excludes local run files and diagnostics from VSIX packages, and `.gitignore` excludes them from Git; do not commit sensitive workspace diagnostics.

## Architecture

CMSIS-Dev has three cooperating layers:

1. Shared workflow core modules own prompt rendering, follow-up normalization, context projection, GitHub/git helpers, and installed/workspace registry merging.
2. A shared Actions service resolves inputs, executes models or transcription, saves outputs/reasoning/metadata, and returns explicit results and follow-ups.
3. UI commands send ordinary turns with one-use launch IDs. The calling chat answers the Action prompts. Both the native tool and the local Codex MCP connection return results to that conversation.

The language-model provider and Chat Diagnostics remain independent extension features. See [docs/architecture.md](docs/architecture.md) for the full architecture notes.

## Credential storage

Activation awaits [initializeSecretStorage](src/secrets.ts) before registering the model provider. The stable keys are `cmsis-dev-github-token` and `cmsis-dev-openai-api-key`; do not add profile, version, workspace, or installation-path suffixes. VS Code namespaces the keys by extension ID and its desktop secret store is application-scoped, so keeping `cmsis-dev.cmsis-dev` unchanged allows reuse across profiles and reinstalls within the same user-data installation.

For each credential independently, initialization checks the current entry, migrates a nonblank legacy entry (`cmsisDev.githubToken` or `cmsisDev.languageModelProvider.apiKey`), then falls back to the extension host's `GITHUB_TOKEN` or `OPENAI_API_KEY`. Values are trimmed; blank values are absent. Persist a migrated value before deleting its legacy entry. Wait for both initialization attempts even if one fails, and show only a generic warning so storage errors cannot disclose credentials or disable unrelated extension features.

Codex authentication belongs to the calling chat. CMSIS-Dev keeps the proxy key in SecretStorage for proxy model discovery and requests and for audio transcription. Actions use chat tool continuations for text generation across providers.

Getters read SecretStorage, not environment variables. Bootstrap happens only at activation: explicit clears delete both current and legacy entries without immediately reimporting environment credentials; a later activation can import them again. Explicit setters replace saved credentials. Do not write credentials to settings, workspace files, logs, diagnostics, tool arguments, or results. Credentials are not synced across machines or separate VS Code user-data stores.

[Credential regression tests](test/secrets.test.cjs) use an in-memory store and isolated fake environment values, restoring the process environment afterward. After compiling, run `node --test test\secrets.test.cjs` for focused validation. In the Extension Development Host, also verify reuse across profiles and uninstall/reinstall without deleting VS Code user data, and verify environment initialization after starting VS Code with the variables inherited.

## Workflow registry

AI actions are loaded dynamically from bundled workflow files in `.cmsis-dev/workflows/` inside the extension installation. Optional workspace files in `.cmsis-dev/workflows/` override bundled workflows with the same `id`.

One YAML file per action is the preferred layout. No per-workflow command needs to be added to `package.json`.

Use `CMSIS-Dev: Create Workflow Overrides` to scaffold editable workspace copies when needed. Add a new workspace `.yml` file under `.cmsis-dev/workflows/`, refresh the **Workflows** view, and launch it from the **Actions** view.

Generic workflows run by collecting declared inputs and rendering `promptTemplate`.

## Workflow schema

The workflow definition contract is intentionally small:

```ts
export interface WorkflowDefinition {
  id: string;
  title: string;
  description: string;
  type: string;
  inputs: WorkflowInputDefinition[];
  promptTemplate?: string;
  reviewFormat?: "prioritized";
  followUps?: WorkflowFollowUp[];
}
```

Supported input types:

- `text`
- `github-pr-context`
- `github-issue-context`
- `git-local-changes-context`
- `run-output-context`
- `github-workflow-run-context`
- `git-commit-context`

Supported follow-ups:

- `openReasoning`
- `openPr`
- `openIssue`
- `openWorkflowRun`
- `postComment`
- `submitPr`
- `commitChanges`
- `fixInChat` (retained for legacy Chat-only keybindings; does not expose **Execute**)

The reserved interactive `commit-changes` Action is not an overridable YAML prompt workflow. It proposes staged/unstaged/nonignored untracked files against `HEAD`, collects file/message review and final confirmation, then commits locally. It accepts optional `additionalInstructions` but not supplied inputs or arbitrary saved-run context; instructions cannot bypass review. The `commitChanges` follow-up carries a validated Review Changes selection and commits its exact staged blobs through a temporary index, preserving unrelated staging and later unstaged edits. Normal hooks run; a changed committed tree triggers a re-review warning. Receipt failures never disguise a successful commit.

Review Changes stages a sole safe candidate automatically or asks the user to refine an AI proposal and confirm staging (explicitly warning on partial-hunk expansion). It captures the index with `git write-tree` and compares that tree with the captured `HEAD`. Review Commit uses `git-commit-context`, pairing each patch with its own commit (first-parent merge and empty-tree root comparisons). Review PR uses a SHA-pinned three-dot comparison; if the SHAs are missing it supplies only the PR-files diff.

Review generation is one-shot. Before generation, `reviewTrace` extracts names from changed operations, searches the selected Git snapshot and follows one further hop for enclosing callers and nearby producers. Numbered excerpts and search limits precede bulk source and historical findings. For remote-only snapshots, only known paths are available from pinned GitHub Contents. Selected revisions share patch and evidence budgets; omissions are not proof that a caller or resource is absent. Reviews offer **Plan Next Steps**; only the resulting plan offers **Execute**.

The reserved `auto-rebase` Action automatically stashes dirty tracked/untracked work, discovers the configured remote’s live symbolic HEAD using `ls-remote --symref` and fetches that default branch, rebases with merge topology and a recovery backup ref, then restores the exact retained stash. Discovery ignores cached remote HEAD refs; only an unadvertised default permits fallback to an advertised `main`, then `master`. Discovery/fetch failures do not silently select a cached branch. Results and resolver context carry `upstreamBranch` for accurate receipts and completion messages. There are no internal stash/rebase confirmations; normal native Chat tool approval remains. Its core fingerprints the full index and tracked/nonignored worktree around the model callback, preserves empty and patch-equivalent commits, and permits only bounded complete high-confidence text resolutions for regular-file modify/modify, add/add and modify/delete conflicts with unambiguous modes. Explicit null content means deletion only for modify/delete conflicts. Replay patches remain available even when repository evidence is truncated. The resolver can request up to 12 safe repository-relative context paths for one additional revision-pinned investigation; malformed structured output gets at most one correction attempt. A paused rebase with no unmerged entries attempts continuation with a no-progress guard. When conflicts remain, UI launches offer Continue Rebase in Chat in the VS Code notification, and the tool returns recovery details to the calling conversation. Pre-rebase errors restore saved work automatically only when HEAD/branch remain unchanged and the worktree is safe. Successful rebase reapplies the exact stash first with `--index`; fallback is allowed only if the failed attempt left the complete index/worktree unchanged. Supported stash conflicts use the same contextual contract, distinct ours/theirs semantics and no rebase continuation or commit. Short completion messages accompany detailed phase-aware receipts with staging limitations; credential-bearing diagnostic URLs are redacted. It never skips commits, drops/pops recovery stashes, aborts/resets, or pushes. Validate with disposable Git repositories, never by rebasing the development workspace.

The reserved `start-work` Action requires one or more open GitHub issues or their URLs; other HTTPS links are supplementary references. The user accepts one [issue-based branch name](README.md#start-work) for the selected checkouts. A supplied `rootPath` limits changes to that checkout. Only dirty checkouts prompt about stashing; stashes include untracked files and are retained. Branch context is saved under each checkout's Git metadata. The Explain Issue template then synthesizes selected issues with bounded HEAD-pinned source/tests/docs, distinguishing evidence from hypotheses and unverified URLs. Its single timestamped result uses `start-work` metadata so **Plan Next Steps** is available; no duplicate issue-copy receipt is saved. Explanation failure/cancellation does not undo or hide successful branch creation. No push is performed.

Example workflow:

```yaml
id: summarize-issue
title: Summarize Issue
description: Produce a concise issue summary for a developer joining the work.
type: summarize-issue
followUps:
  - openReasoning
  - openIssue
inputs:
  - id: issue
    label: GitHub Issue
    type: github-issue-context
    required: true
promptTemplate: |
  Summarize this issue for a developer who is new to the codebase.

  Repository: {{owner}}/{{repo}}
  Issue: #{{issueNumber}} {{issueTitle}}

  Description:
  {{issueBody}}

  Comments:
  {{issueComments}}
```

## Prompt placeholders

Prompt templates use simple `{{placeholder}}` replacement. Missing values render as an empty string.

### github-pr-context placeholders

For input id `pr`:

- `{{pr_owner}}`, `{{pr_repo}}`, `{{pr_prNumber}}`, `{{pr_prTitle}}`
- `{{pr_author}}`, `{{pr_headRef}}`, `{{pr_baseRef}}`, `{{pr_prBody}}`
- `{{pr_fileSections}}`, `{{pr_prUrl}}`
- `{{pr_repoPath}}`, `{{pr_workspaceFolder}}` when the PR matches a local repo in the current VS Code workspace

Compatibility placeholders for single-PR workflows are also provided:

- `{{owner}}`, `{{repo}}`, `{{prNumber}}`, `{{prTitle}}`, `{{author}}`
- `{{headRef}}`, `{{baseRef}}`, `{{prBody}}`, `{{fileSections}}`, `{{prUrl}}`
- `{{repoPath}}`, `{{workspaceFolder}}` when the PR matches a local repo in the current VS Code workspace

### github-issue-context placeholders

For input id `issue`:

- `{{issue_owner}}`, `{{issue_repo}}`, `{{issue_number}}`, `{{issue_title}}`
- `{{issue_author}}`, `{{issue_body}}`, `{{issue_state}}`, `{{issue_labels}}`
- `{{issue_assignees}}`, `{{issue_commentsCount}}`, `{{issue_comments}}`
- `{{issue_linkedPrs}}`, `{{issue_relatedIssues}}`, `{{issue_url}}`
- `{{issue_repoPath}}`, `{{issue_workspaceFolder}}` when the issue matches a local repo in the current VS Code workspace

Compatibility placeholders for single-issue workflows are also provided:

- `{{owner}}`, `{{repo}}`, `{{issueNumber}}`, `{{issueTitle}}`, `{{issueAuthor}}`
- `{{issueBody}}`, `{{issueState}}`, `{{issueLabels}}`, `{{issueAssignees}}`
- `{{issueCommentsCount}}`, `{{issueComments}}`, `{{linkedPrs}}`, `{{relatedIssues}}`, `{{issueUrl}}`
- `{{repoPath}}`, `{{workspaceFolder}}` when the issue matches a local repo in the current VS Code workspace

### git-local-changes-context placeholders

For input id `localChanges`:

- `{{localChanges_repoPath}}`, `{{localChanges_workspaceFolder}}`
- `{{localChanges_currentBranch}}`, `{{localChanges_defaultBranch}}`, `{{localChanges_compareRef}}`
- `{{localChanges_changedFiles}}`, `{{localChanges_changedFilesCount}}`, `{{localChanges_fileSections}}`
- `{{localChanges_latestLocalReview}}`, `{{localChanges_pullRequestTemplates}}`

Compatibility placeholders for single-repo local review workflows are also provided:

- `{{owner}}`, `{{repo}}`, `{{repoPath}}`, `{{workspaceFolder}}`
- `{{currentBranch}}`, `{{defaultBranch}}`, `{{compareRef}}`
- `{{changedFiles}}`, `{{changedFilesCount}}`, `{{fileSections}}`
- `{{latestLocalReview}}`, `{{pullRequestTemplates}}`

### git-commit-context placeholders

For input id `commits`:

- `{{commits}}`, `{{commits_repoPath}}`, `{{commits_workspaceFolder}}`
- `{{commits_currentBranch}}`, `{{commits_defaultBranch}}`, `{{commits_compareRef}}`
- `{{commits_changedFiles}}`, `{{commits_changedFilesCount}}`
- `{{commits_selectedCommits}}`, `{{commits_fileSections}}`
- `{{commits_owner}}`, `{{commits_repo}}` when GitHub remote metadata is available

Compatibility placeholders for single-repo commit review workflows are also provided:

- `{{owner}}`, `{{repo}}`, `{{repoPath}}`, `{{workspaceFolder}}`
- `{{currentBranch}}`, `{{defaultBranch}}`, `{{compareRef}}`
- `{{changedFiles}}`, `{{changedFilesCount}}`
- `{{selectedCommits}}`, `{{fileSections}}`

### run-output-context placeholders

For input id `sourceRun`:

- `{{sourceRun}}`, `{{sourceRun_workflowId}}`, `{{sourceRun_workflowTitle}}`
- `{{sourceRun_outputFile}}`, `{{sourceRun_reasoningFile}}`, `{{sourceRun_output}}`
- `{{sourceRun_repositoryRoot}}` when the saved run records a local repository

Compatibility placeholders for single-continuation workflows are also provided:

- `{{sourceWorkflowId}}`, `{{sourceWorkflowTitle}}`
- `{{sourceOutputFile}}`, `{{sourceReasoningFile}}`, `{{sourceOutput}}`
- `{{sourceRepositoryRoot}}` from the same saved run when available


## Create Action Workflow

Use **CMSIS-Dev: Create Action Workflow** to scaffold a custom `prompt` workflow in the workspace. The creator uses required inputs and inserts their input-scoped placeholders. It offers `openReasoning` and `fixInChat` for any prompt workflow, `openPr` and `postComment` with PR context, `openIssue` with issue context, and `openWorkflowRun` with workflow-run context. Built-in Git follow-ups rely on metadata from their corresponding workflows. The generated file can be edited directly for more detailed prompts or advanced input definitions.

## Actions tool

The extension declares `cmsisDevActions` in `contributes.languageModelTools` and registers it with `vscode.lm.registerTool`. The opt-in loopback MCP endpoint uses that same declaration and runtime adapter. It checks the destination host, the bearer token and workspace trust. New MCP runs receive VS Code confirmation, and the endpoint configuration is scoped to the workspace.

| Argument | Contract |
| --- | --- |
| `operation` | `list` discovers Actions. `run` starts one. `continue` and `cancel` use the latest continuation returned by that run. `read-handoff` retrieves context for an editor-launched follow-up. |
| `actionId` | Required for `run`. It identifies a workflow or a guarded built-in. |
| `requestId` | One-use identifier for UI launches. For `run`, pass it with the original `actionId`. For `read-handoff`, pass the launch ID and then each `nextRequestId` to retrieve the complete context. |
| `inputs` | Optional values for direct runs, keyed by declared workflow input ID. |
| `additionalInstructions` | Optional guidance from the conversation for direct runs. |
| `runOutputUri` | Optional local saved-output URI. **Plan Next Steps** requires an eligible run. |
| `continuation` | Required by `continue` and `cancel`. The identifier rotates on each accepted call. |
| `text` | The current chat's answer. Omit it while requesting further pages, then submit it once for the complete prompt. |

Discovery returns the live catalog without executing Actions. The service validates direct inputs against the current workflow and prompts for missing required inputs. Interactive built-ins retain their input contracts and confirmations.

Supported supplied-context shapes are:

- PR: `{ "owner": "org", "repo": "repository", "pullNumber": 123 }`, `"org/repository#123"`, or `"https://github.com/org/repository/pull/123"`.
- Issue: `{ "owner": "org", "repo": "repository", "issueNumber": 456 }`, `"org/repository#456"`, or `"https://github.com/org/repository/issues/456"`.
- CI run: `{ "owner": "org", "repo": "repository", "runId": 789 }`, `"org/repository#789"`, or `"https://github.com/org/repository/actions/runs/789"`.
- Local repository: `{ "rootPath": "<absolute repository path>" }`, `{ "repoPath": "<absolute repository path>" }`, or `"<absolute repository path>"`.
- Saved-run input: a string containing an absolute output path or file URI.
- Commit context: a whitespace- or comma-separated string of commit refs or ranges (`"abc1234 def5678"` or `"main..HEAD"`), or `{ "rootPath": "<absolute repository path>", "commits": "abc1234 def5678" }`.

Place each value under its declared workflow input ID in `inputs`; unknown input IDs and context-object keys are rejected. Missing optional inputs are skipped rather than prompting.

A workflow that needs generation returns `awaiting-chat` with its first prompt page and a continuation ID. The agent reads any remaining pages, generates the answer in its current conversation, and sends it back through `continue`. The workflow can request another answer or finish with `completed`, `cancelled`, `failed`, or `needs-attention`. Final results carry the saved-run URI and available recovery or follow-up details. When no run could be saved, the tool can return an inline excerpt.

The extension leaves transcript ownership to the chat. Each Action can use earlier turns through its agent, and future turns can use its returned result. The extension retains invocation-scoped inputs and pending work only. Unused UI launch IDs expire after five minutes. Unused continuations expire after ten minutes, cancelling pending work through the workflow's normal cleanup. Consumed IDs cannot be replayed. Saved records identify new generation as **Active Chat** because the tool interface does not report the actual model or token counts.

[transcribe-audio.yml](.cmsis-dev/workflows/transcribe-audio.yml) declares `id: transcribe-audio`, `type: transcribe-audio`, and `inputs: []`. Its `promptTemplate` owns the report/executive-summary writing instructions for both section summaries and their final combination. The handler renders it through `renderPromptTemplate`: section calls populate `transcript` and leave `sectionSummaries` empty; the combination call does the reverse, preserving chronological section order. No editorial prompt is prepended in TypeScript. Overrides with missing/blank templates inherit the bundled template during workflow normalization. Recording usage and the full transcript remain deterministic report sections, outside model output. Transcription requires an empty input list. Built-in prompt workflows can inherit their context input from the bundled definition when an override supplies an empty list. Custom prompt workflows declare at least one input. The native guard rejects changes to its type/input contract. The shared catalog, grouped Tree, **Run AI Action** picker, existing `cmsisDev.transcribeAudio` command, and Chat all dispatch through the same service. Supplied workflow inputs, additional instructions, saved-run context, and reviewed selections are unsupported for transcription and fail before media processing. The handler preserves the interactive media picker, optional media-tool consent, cancellation and cleanup. Saved runs use the `transcribe-audio` ID, the common timestamped naming format, and the effective configured title.

### Extension-host validation

- List Actions with `#cmsisDevActions List available CMSIS-Dev Actions.` in a tool-enabled standard Chat.
- In a Codex conversation with the native Actions tool available (or using the optional MCP bridge), run Start Work in a disposable repository. Check that the ordinary turn stays in the same conversation and that the issue explanation reflects an earlier decision in that thread. Run a second Action and check that it uses the first result. Repeat in a separate chat and verify that it starts with its own context. Cancel an Action at a picker and during a continuation, and check that consumed launch and continuation IDs cannot be replayed.
- Run bundled and custom workspace workflows; verify override precedence and helpful invalid-input errors.
- Run local/GitHub contexts safely and continue a selected run with `runOutputUri`. Verify that only `#cmsisDevActions` is contributed and registered. Run transcription through the grouped Tree, **Run AI Action**, its retained Command Palette command, and the shared Chat tool; verify YAML title/description/prompt overrides (including long-recording combination and fallback for older overrides), timestamped run ID/title metadata, tool confirmation, optional media-tool consent, cancellation and temporary-file cleanup.
- Verify **Plan Next Steps** is available on eligible saved runs and **Execute** appears on saved plans. Check that Action and follow-up launches display a short message and leave detailed context in the tool. Use a chat with an existing draft and attachments to check that the model, mode, and draft are retained. Check that a later Action can refer to the prior saved result.
- Verify saved output/reasoning/metadata, retention, run refresh, and explicit follow-up confirmations. Publishing, pushing, and committing are not automatic tool follow-ups. Test the explicit `commit-changes` Action in a disposable repository only: AI proposal, editable file/message review, final confirmation, commit hash receipt and no push. Verify full-file semantics for partially staged selections, unrelated index preservation, staged deletion/rename and untracked paths, declined dialogs, hook failures and branch/index/content races. With metadata/full diagnostics enabled, verify both model requests can update chat diagnostics without invalidating review, exposing diagnostic contents to the model, or including diagnostics in the commit; repeat with a nested workspace folder. Real mutations must still abort with affected paths or Git state in the error. Cancellation after a successful commit must still report completion. The saved-run **Commit Changes** follow-up must invoke the reviewed Commit Changes handoff and keep explicit confirmation/no-push behavior.
- Reload to check registration/disposal, provider models, workflow diagnostics, Chat Diagnostics, and retained runs. Natural-language selection is model-dependent; test explicit tool references rather than assuming every chat mode invokes tools.

## Output model

Each workflow run can produce three related files:

- `<output>.md`
- `<output>.md.reasoning.md`
- `<output>.md.meta.json`

The Markdown output is the source of truth for user-editable follow-ups. `Post Comment` reads the current draft and turns priority headings with `path:line` anchors into inline comments when those lines are present on the right side of the PR patch. Unanchored findings go in the review body. `Submit PR` parses the current draft into the PR title and body.

Proxy request diagnostics are separate from workflow runs. The `requestDiagnostics` setting defaults to `metadata`; `full` stores complete request and response JSON under `.cmsis-dev/chat-diagnostics/` in the first local workspace folder, while `off` stops new capture. `maxDiagnosticsRequests` (default 50) and `maxDiagnosticsSessions` (default 20) bound the history; the request limit also bounds complete request files. Internal provider requests can appear alongside chat requests when correlated; totals include only retained requests, and missing provider usage is shown as unavailable or partial. Cached input and reasoning output are subsets, not additional tokens. See [README.md](README.md#chat-diagnostics) for user-facing controls and privacy details.

## Packaging notes

`npm run package:vsix` invokes `scripts/package-vsix.js`. VSIX packaging calls `vscode:prepublish`, which runs `build:dev` once to replace stale generated output and compile the extension. The checked-in `.vscodeignore` keeps workspace runs, diagnostics, and development sources out of the VSIX while retaining bundled workflows and runtime dependencies.

The package includes the MCP SDK for the local bridge, YAML for workflow loading, and Zod for schema validation.


## Create Demo compatibility

The [host adapter](resources/demo_creator.py) verifies the storyboard against a pinned revision and builds the offline renderer from the **image digest embedded in the verified release archive**. Keep the version and SHA-256 in [createDemo.ts](src/workflows/createDemo.ts) synchronized with the published CLI, not the mutable container tag. The v0.0.1 release defaults to VS Code 1.109.5, below this extension’s engine requirement. Both modes therefore use the verified 1.125.0 editor override.

The [renderer](resources/demo_workbench_renderer.py) uses visible keyboard and pointer interactions. The [observer](resources/demo_workbench_probe.js) reads source locations; it does not run demonstrated commands. The upstream renderer owns the editor, localized command labels, structured actions, audio and encoding. The extension adds the built-in command allowlist, source checks, label binding across preflight and recording, hardware fixtures and failure evidence.

When upgrading, run the regression suite and render both a workbench Quick Open scene with a verified file and line, and a VSIX command with a visible result. Test a multi-scene webview interaction if the upstream action format changes. Check that failed preflight leaves an earlier recording intact.

## Publishing the walkthrough

Keep the [production plan](docs/demo-video-plan.md) and README images in Git. The viewer guide (`demo.md`), player, recordings and playback assets belong in **CMSIS-Dev-Demo.zip**, not in the Git checkout or VSIX. Do not include raw diagnostics or credentials.

Attach the ZIP to the relevant [GitHub Release](https://github.com/brondani/CMSIS-Dev/releases) alongside the VSIX. Publishing the VSIX does not upload the demo. Before publishing, extract the ZIP, verify the video hashes against `production/manifest.json`, check the guide’s relative links, and test the player in Edge or Chrome. Update the README with the release-specific link once the asset exists.
