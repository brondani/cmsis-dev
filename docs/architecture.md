# CMSIS-Dev MVP Architecture

## Scope

This document describes the current MVP as implemented in the VS Code extension, its UI commands, and its Actions tool in VS Code Chat and local Codex sessions.

Two boundaries are important:

- Workflow registration is currently local: bundled workflows shipped with the extension, plus optional workspace overrides and built-in definitions supplied by the extension.
- GitHub is currently a context source and execution target, not a remote workflow registry.

That distinction matters for extensibility: adding workflows from a GitHub repository is not a first-class feature yet, but the current registry design leaves a clear insertion point for it.

## Architecture Overview

CMSIS-Dev has three cooperating layers:

1. Shared workflow core modules own registry loading/merging, context projection, prompt rendering, and follow-up normalization.
2. A shared Actions service owns input collection, Action prompts, audio transcription, saved runs, and follow-up metadata.
3. UI commands submit ordinary chat turns. Native VS Code and local MCP adapters expose the same Actions tool.

```mermaid
flowchart LR
  UI["Actions / Commands / SCM / Runs"] --> Chat["Active chat and its history"]
  Chat <-->|requests, prompts and results| Tool["CMSIS-Dev Actions tool"]
  Tool <-->|dispatch and continuation| Service["Actions service"]
  Registry["Bundled and workspace workflows"] --> Service
  Context["GitHub, local Git and saved runs"] --> Service
  Service --> Saved["Saved output and metadata"]
  Saved --> FollowUps["Explicit follow-up actions"]
```

## Core Design

The central abstraction is `WorkflowDefinition`. Prompt workflows are data: the extension reads YAML, normalizes it, and drives the Actions view and tool catalog from the same definitions. Guarded Actions use native handlers for operations such as Git writes, media uploads and recording.

The refactor has introduced shared workflow core modules:

- `src/workflowCore.ts` contains pure prompt rendering and follow-up normalization.
- `src/workflowConfig.ts` contains workflow file loading and installed/workspace merge behavior.
- `src/workflowContextCore.ts` contains VS Code-free context value projection and formatting for PR, issue, and workflow-run inputs.
- `src/githubCore.ts` contains VS Code-free GitHub API data fetching and write helpers used by the extension facade and Actions context providers.
- `src/localGitCore.ts` contains VS Code-free local git data fetching, diff formatting, PR template loading, and latest local review lookup used by the Actions context providers.

That gives the MVP a simple separation of concerns:

- Workflow files define intent: inputs, prompt template, follow-ups.
- The extension implements interaction and execution.
- The shared Actions service implements execution and persistence once for every entry point.
- The tool adapters expose discovery, execution and continuation to the current chat.
- GitHub and local git integrations are context providers rather than workflow-specific logic.

## VS Code Extension Layer

The extension entrypoint is `src/extension.ts`. It wires together four responsibilities:

- View registration: `ActionsProvider`, `WorkflowsProvider`, `RunsProvider`, and `ChatDiagnosticsProvider`.
- Commands: run action, refresh, create overrides, follow-up actions, token management, delete runs.
- Watchers and diagnostics: workflow and run file changes refresh the views. Changing `cmsisDev.workflowConfigPath` or workspace folders rebinds the watchers and refreshes the catalog and YAML diagnostics.
- Chat lifecycle manages the Actions tool, pending launches, and the optional local MCP server.

**Run AI Action**, SCM, and saved-run commands send a normal message using the existing Chat view. A one-use launch ID identifies the command's local options, including the SCM selection or saved-run URI. VS Code 1.131 and newer keep the draft and attachments in the composer.

Only a saved plan exposes **Execute**. It submits a short ordinary turn with `preserveInput`. The current plan text, including any unsaved edits, is held in memory and retrieved through `read-handoff` using one-use page IDs. **Fix in Chat** and **Continue Rebase in Chat** use the same path. VS Code retains the selected mode and model.

The UI surface is intentionally thin:

- `ActionsProvider` shows runnable workflows grouped by development stage.
- The `Actions` toolbar exposes **Create Action Workflow**, reasoning level and integration configuration.
- `WorkflowsProvider` shows the effective workflow files, labeled as `installed` or `workspace`.
- `RunsProvider` shows generated outputs from the runs directory and supports multi-select deletion.
- `ChatDiagnosticsProvider` shows retained proxy requests by chat session; `chatDiagnosticsTrace` derives timing, token usage, and payload composition for the trace webview.

This keeps the views declarative. They render the current model but do not own workflow semantics.

## Credential Storage

[secrets.ts](../src/secrets.ts) owns the stable SecretStorage entries `cmsis-dev-github-token` and `cmsis-dev-openai-api-key`. Activation awaits initialization before model-provider registration. Each credential resolves independently in this order: saved current entry, legacy entry migrated to the current key, then `GITHUB_TOKEN` or `OPENAI_API_KEY` inherited by the extension host. Only nonblank, trimmed values are imported, without prompting or overwriting saved credentials. Migration stores the new entry before deleting the legacy one.

VS Code namespaces secrets by extension ID; its desktop store is application-scoped, not profile-, workspace-, or extension-version-scoped. Reuse across profiles and extension reinstalls therefore relies on the same `cmsis-dev.cmsis-dev` ID and intact VS Code user-data/secret storage, not on a custom plaintext cache. Separate machines, distributions, and user-data stores do not share credentials automatically.

Getters only read the current secret entries. Explicit setters replace saved values and remove legacy entries; clear operations delete both key names and do not reimport environment values until the next activation. Initialization waits for both credentials even on failure; activation warns generically and continues registering unrelated features. Neither credential values nor raw initialization errors are included in that warning. See [integration setup](../README.md#configure-integrations) for environment and persistence limitations.

## Native Actions Tool and Shared Service

The extension contributes `cmsisDevActions` as a native tool and exposes that same schema through the optional Codex MCP server. The tool reads the effective catalog on each request. The operations and input shapes are documented in the [Actions tool contract](../DEVELOPMENT.md#actions-tool).

Discovery reads the effective registry without executing Actions and includes titles, descriptions, inputs, and context requirements, including workspace workflows, transcription, and Commit Changes. Execution resolves the current definition, validates supplied values, and collects unresolved required context interactively. Unknown IDs produce helpful errors rather than guessed actions. Commit Changes rejects all YAML definitions claiming its ID. Start Work, Auto Rebase, Create Demo, and Transcribe Audio accept YAML presentation overrides while enforcing their native type and exact input contracts.

The Actions service owns context collection, prompt construction, persistence, and follow-up metadata. The calling agent answers Action prompts inside its own conversation. Each running Action has one pending generation request, and the tool issues its next continuation ID after accepting the current one. The tool pages large prompts and bounds final result excerpts. UI launches and pending runs expire independently.

The repository-specific Source Control commands forward the Git provider's local root. Review Changes and Review Commit validate it against discovered workspace repositories before collecting local evidence. Start Work and Auto Rebase receive it through their guarded `rootPath` input. Plan Next Steps passes the source repository from saved-run metadata to the prompt and embeds it in the generated plan when known. Execute and Fix in Chat provide the current text and any recorded repository through the Actions tool.

Context providers intentionally pass bounded, read-only evidence (selected diffs, targeted metadata, and explicit references) rather than dumping whole repositories into prompts.

Tool results return a status (`completed`, `cancelled`, `failed`, or `needs-attention`), the action ID, and the saved-run URI or an inline excerpt when no run could be saved. They also carry available follow-ups. Publishing, pushing, and committing are never automatically executed follow-ups. Git-writing Actions disclose their behavior: `commit-changes` requires file/message review and a final modal confirmation; `review-changes` may stage a sole safe candidate automatically and requires selection/confirmation for ambiguous or partially staged candidates; `start-work` accepts a branch name and asks about stashing only for dirty checkouts; `auto-rebase` automatically saves work, fetches, rebases and restores work without extra dialogs, resolves supported conflicts contextually, and offers **Continue Rebase in Chat** in the notification for unresolved UI-launched runs. None pushes automatically.

Preparation is side-effect-free and describes model/audio requests and output writes before execution, requesting confirmation where appropriate. Cancellation flows through context resolution, requests, transcription where supported, and persistence; it must not become a successful partial run or leave transient media behind. Secrets stay in existing authentication/SecretStorage paths, not tool arguments or results. Supplied inputs cannot override arbitrary prompt placeholders or bypass context validation.

The reserved `commit-changes` Action is defined separately from overridable prompt workflows and dispatched through `src/workflows/commitChanges.ts`. It uses the same in-chat generation path as prompt workflows. `src/commitChangesCore.ts` uses NUL-delimited porcelain status, literal pathspecs, an index snapshot and per-file fingerprints; it refuses branch/index/content changes during review and reports the affected paths or Git state. Saved-run and chat-diagnostics directories are filtered consistently from candidate discovery and index validation, including diagnostics in the first local workspace folder when it differs from the repository root. AI JSON paths are allowlisted, the user edits the selection, and a second request generates a one-line subject from only the approved paths. After final confirmation, `git commit --only` stages selected full working-tree paths while preserving unrelated index entries; selected untracked files are added first. Normal hooks run, cancellation is checked immediately before writes but cannot terminate an in-flight commit, and successful commits remain completed even if receipt persistence fails. Per-repository invocation guards prevent overlapping Commit Changes runs. Ignored files, run directories and chat diagnostics are excluded; changed submodules, unborn/detached branches and in-progress operations are unsupported. The `commitChanges` saved-run follow-up now invokes this reviewed commit handoff directly.

Review Changes first prepares the staged selection: a sole safe unstaged candidate is staged automatically; ambiguous and partially staged candidates use an AI-proposed native multi-picker and explicit confirmation. It then reviews the index against `HEAD` and persists the selected paths and index entries. Its Commit Changes follow-up revalidates branch, `HEAD`, and those selected entries, builds a temporary private index from the reviewed HEAD plus reviewed blobs, and runs normal Git hooks/commit. Later unstaged edits and unrelated staging are preserved. Hook-modified commit trees produce an explicit re-review warning, without resetting Git state. To implement fixes, use **Plan Next Steps**, then **Execute**. The `fixInChat` key remains for existing Chat-only keybindings.

Review Commit uses `git-commit-context` to select one or more immutable commits, comparing each with its first parent (or the empty tree for root commits), without modifying Git state. Review evidence is bounded and revision-pinned: instructions-as-data, changed functions, token-matched callers, related tests/configuration/docs, linked issues, saved branch context, and matching prior findings. It records missing/truncated evidence and forbids claims of executed tests; no arbitrary URL is fetched and no validation command is run by the generator. Earlier severity is preserved unless new evidence justifies an explanation.

Auto Rebase is a reserved built-in (`auto-rebase`) with separate rebase and stash-restoration engines. Both use the same worktree snapshots, conflict checks, and resolution staging. It automatically retains a tracked/untracked stash when dirty, discovers the configured remote’s live symbolic HEAD (ignoring stale local remote-HEAD caches), fetches that default branch, and rebases preserving merges and an original-tip backup, and restores work without internal confirmation dialogs. Supported regular-file text conflicts include modify/modify, add/add and modify/delete with consistent modes. Strict structured high-confidence resolutions use revision-pinned repository/parent-issue evidence and replay/stash patches. A bounded second attempt can investigate explicitly requested safe source/test paths or correct malformed JSON. Null content is permitted only for evidence-backed modify/delete deletion. The resolver compares the index, branch, HEAD, and worktree fingerprints before writing its answer. It leaves ignored files and untracked CMSIS-Dev artifacts in place and checks for collisions with incoming tracked paths before rebasing. Empty and patch-equivalent commits are retained; paused no-conflict states attempt continuation with a no-progress guard. The VS Code notification offers **Continue Rebase in Chat** for unresolved UI-launched runs. The follow-up submits the receipt in the current chat using its selected mode. Pre-rebase errors restore saved work only on the unchanged expected branch/HEAD with a safe worktree. Credential-bearing diagnostic URLs are redacted. Receipts and handoff failures cannot erase the actual persistent Git state. After completed rebase, restoration uses the exact stash with `--index`; it retries without `--index` only when the failed attempt leaves the captured index and worktree state unchanged. Stash conflicts use the same contextual resolution with distinct phase semantics and explicit staging limitations. Recovery stashes are retained, never dropped/popped. Pending rebase and restoration handoffs are distinct; local work is not committed and a completed rebase is not continued. No push, automatic reset/abort, or skipped commits occurs.

Start Work requires open GitHub issues or their links, with optional supplementary HTTPS references. It validates one [issue-based branch name](../README.md#start-work) across the selected checkouts and collects dirty-checkout stash decisions before switching any of them. Each checkout branches from its freshly fetched remote main/default tip without upstream tracking; any stash includes untracked files and is retained. Branch/parent-issue context is stored under each checkout's Git metadata. If one switch fails, the result identifies changes already made. The Explain Issue template runs once, reusing bounded HEAD-pinned repository source/tests/docs and matching saved parent issues without inventing a changed-file review. The single timestamped result retains `start-work` metadata and exposes **Plan Next Steps**. Failed/cancelled explanation generation still reports successful branch creation. In-progress Git operations and conflicts are rejected.

Transcribe Audio is a YAML-backed native Action defined in [transcribe-audio.yml](../.cmsis-dev/workflows/transcribe-audio.yml). Transcription requires the matching ID and type and an empty input list. Built-in prompt workflows may inherit their context input from bundled YAML. Its shared catalog and Tree/picker entries honor configured title/description overrides. The handler loads the effective YAML `promptTemplate` for both section summaries (`{{transcript}}`) and their chronological combination (`{{sectionSummaries}}`), with the unused variable empty. Missing/blank workspace templates inherit the bundled template. All report/executive-summary generation guidance lives in YAML; recording usage and the full transcript are added deterministically outside model output. The guarded dispatcher rejects supplied inputs, instructions, or saved-run context instead of silently ignoring them. It uses the sole `cmsisDevActions` Chat tool and retains the `cmsisDev.transcribeAudio` Command Palette command; no standalone transcription tool is contributed or registered. Media-tool installation remains optional and confirmed, and temporary audio is cleaned up on completion or cancellation. New runs use the common timestamped filename, `transcribe-audio` workflow ID, and effective configured title without altering existing saved runs.

### Create Demo

[Create Demo](../src/workflows/createDemo.ts) pins a Git revision, gathers the selected brief, PR and extension context, and saves a storyboard for review. It does not record while drafting. **Render Demo Video** uses the verified Demo Creator v0.0.1 release and Microsoft VS Code 1.125.0 in both workbench and VSIX modes. The [renderer](../resources/demo_workbench_renderer.py) drives visible controls in an isolated offline desktop. The probe checks activation and editor state rather than invoking demonstrated commands.

Preflight and recording use fresh editors. [Repair handling](../src/workflows/demoRepair.ts) works on a copy and rechecks the sequence before saving corrections. See [Create Demo compatibility](../DEVELOPMENT.md#create-demo-compatibility) for the version pins and validation steps.

## AI Execution Layer

The current chat owns model selection, model authentication, permissions, and conversation history. A Codex session with native tool access does not need the MCP bridge. CMSIS-Dev does not switch a thread’s provider; [start a new chat when changing providers](../README.md#connect-codex). The Action sends each prompt through its existing tool call, and the agent supplies text through the continuation. Saved Action metadata identifies the source as **Active Chat**. The calling tool interface does not report model IDs or usage metrics.

The extension's OpenAI-compatible provider remains an option in the VS Code model picker. Audio input is processed by the configured transcription provider before the current chat summarizes the transcript.

The proxy provider also records bounded diagnostics according to `cmsisDev.languageModelProvider.requestDiagnostics`. Metadata mode retains timing, reported usage, and outgoing payload sizes; full mode additionally retains request/response JSON. The first local workspace folder holds the session index and full records in `.cmsis-dev/chat-diagnostics/`. The trace distinguishes internal requests from chat requests, peak input from cumulative usage, and missing usage from reported zero. Cached and reasoning counts are subsets of input and output respectively, not additional billable totals.

## Workflow Registry

### Current registry sources

The workflow registry is implemented in `src/workflowConfig.ts`.

The extension merges bundled YAML with workspace definitions, then completes the catalog with [guarded Actions](../src/actionDefinitions.ts) and [Commit Changes](../src/commitActionDefinition.ts). The default workspace location is `.cmsis-dev/workflows/`. The `cmsisDev.workflowConfigPath` setting can select another directory or YAML file. **Plan Next Steps** is available only as a Follow-up, not in the standalone catalog.

Merge rule:

- Workflows are keyed by `id`.
- A workspace workflow with the same `id` replaces the bundled one.

```mermaid
flowchart LR
  Installed["Installed workflows"] --> Merge["Merge by workflow id"]
  Shared["Future shared source"] -. optional .-> Merge
  Workspace["Workspace/local overrides"] --> Merge
  Merge --> Effective["Effective workflow catalog"]
```

Normalization then fills in required defaults for the built-in workflow types (`review-pr`, `review-changes`, `review-commit`, `create-pr`, `explain-issue`, `explain-ci-failure`, `plan-next-steps`, and `transcribe-audio`).

### Why this matters

This gives two useful sharing modes:

- Extension-wide shared actions: bundled workflows travel with the extension version.
- Team-wide repo actions: workspace overrides live in the repository and can be versioned with source code.

### GitHub-hosted workflows

The MVP does not yet load workflows directly from GitHub. If that is added, the clean insertion point is another loader that returns `WorkflowDefinition[]` and participates in the merge before workspace overrides are applied.

A likely precedence order would be:

1. installed
2. GitHub-shared
3. workspace override

The existing merge-by-`id` logic already matches that model.

## Action Definition Schema

The contract for workflow files is intentionally small:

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

Configurable Follow-up identifiers in the [workflow schema](../src/workflowSchema.ts):

- `openReasoning`
- `openPr`
- `openIssue`
- `openWorkflowRun`
- `postComment`
- `submitPr`
- `commitChanges`
- `openDemoStoryboard`
- `renderDemoVideo`
- `fixInChat` (legacy Chat keybindings)

The wizard only offers options compatible with the selected inputs. The Runs view also derives commands from the source workflow, recorded context and files on disk. For example, **Review Commit** needs a commit receipt and **Open Demo Video** needs an existing recording. These are not additional YAML identifiers.

The YAML schema is enforced in `src/workflowDiagnostics.ts`, which validates open workflow documents and surfaces errors as VS Code diagnostics.

## Context Providers

Context resolution is shared behind the Actions service. `src/workflowContextCore.ts` owns flat placeholder values and formatting for GitHub PR, issue, and workflow-run contexts. `src/githubCore.ts` owns VS Code-free GitHub API calls, and `src/localGitCore.ts` owns local git data fetching, default branch resolution, diff formatting, PR templates, and latest local review lookup. Input validation, provider selection, VS Code pickers, and SecretStorage remain separate from rendering. Both UI and native-tool invocations use the same provider pipeline; supplied input-ID keyed values replace missing picker values, not the validation boundary.

Each input type maps to a provider:

- `text`: prompts the user directly.
- `github-pr-context`: selects a PR, fetches PR metadata and file patches, and injects placeholders.
- `github-issue-context`: selects an issue, fetches issue metadata, comments, and linked references.
- `git-local-changes-context`: selects a local repository and prepares staged or branch diffs. Create PR reads PR templates and reuses a local review only when its repository, branch, and staged tree match the committed snapshot.
- `git-commit-context`: selects one or more commits and collects revision-pinned commit patches against each commit's first parent (or empty tree).
- `run-output-context`: selects a previous CMSIS-Dev run output.
- `github-workflow-run-context`: fetches a GitHub Actions workflow run and its jobs and steps. It shares a bounded log budget across up to three failing jobs and reports omitted jobs or unavailable logs.

These providers isolate external data collection from prompt construction. The prompt renderer only sees a flat `Record<string, string>`, and shared context helpers merge input-scoped placeholders while preserving the first resolved bare alias such as `owner`, `repo`, or `fileSections`.

That flat-value contract is a strong design choice for an MVP:

- workflow YAML stays simple,
- templates stay string-based,
- new providers can be added without changing the renderer.

## Language Model Integration

The execution pipeline depends on one narrow generated-output shape:

```ts
interface GeneratedReview {
  agentName: string;
  modelName: string;
  content: string;
  metrics: ActionMetrics;
}
```

Workflow code consumes the returned text and elapsed-time metrics through the same interface across chat providers. Earlier decisions live in the conversation. Inputs collected from the workspace remain scoped to the current run.

## Execution Pipeline

The full Action runs through the calling conversation.

```mermaid
sequenceDiagram
  participant U as User
  participant C as Active chat
  participant T as Actions tool
  participant A as Actions service
  participant F as Saved runs

  U->>C: Request Action or select it in VS Code
  C->>T: Start Action
  T->>A: Validate inputs and collect evidence
  loop Each required generation step
    A-->>T: Request text for the rendered prompt
    T-->>C: Prompt and continuation
    C->>T: Answer with relevant chat context
    T->>A: Resume workflow with answer
  end
  A->>F: Save output and metadata
  A-->>T: Final result and saved run URI
  T-->>C: Result enters conversation history
  C-->>U: Report result and provide saved run link
```

## Prompt Construction

Prompt construction is deliberately dumb and predictable:

```ts
function renderPromptTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_full, key) => values[key] ?? "");
}
```

That simplicity is useful for workflow authors:

- no embedded code in workflow files,
- no hidden execution model,
- no workflow-specific renderer branching.

The tradeoff is that complex templating logic must be expressed either as a richer context provider or as prompt wording.

## Output Model and Follow-ups

Runs are saved by default under `.cmsis-dev/runs/`. An alternate workflow location can change the sibling runs directory. [Retention](../src/runRetentionCore.ts) groups related files under the Markdown output name.

| Output | Additional files |
| --- | --- |
| Prompt workflow | Metadata (`.meta.json`) and a run log (`.reasoning.md`) containing the prompt and supporting details. |
| Commit, rebase or transcription | Action-specific metadata; no general reasoning log is required. |
| Create Demo | Metadata and `.demo.json`; a retained `.demo.vsix` for extension recordings, `.demo.webm` after a successful render, and optional failure report and screenshot. |

**Post Comment** uses the editable review draft to build a GitHub review, including inline comments when valid anchors exist. **Submit PR** parses the edited title and body. Both require confirmation. **Commit Changes** on a review uses the verified staged selection, not the Markdown text.

## How Abstractions Isolate Concerns

`WorkflowDefinition`

- isolates action intent from execution code.

Input providers

- isolate GitHub and git access from prompt rendering.

Prompt rendering

- isolates template expansion from context collection and model execution.

VS Code language model integration

- isolate model-specific transport details from workflow behavior.

Metadata sidecars

- isolate execution state and follow-up context from the visible markdown output.

Native tool adapter

- isolates standard Chat discovery and result formatting from shared execution and direct UI commands.

## Extensibility

### Add a new workflow

The lowest-friction extension point is a new workflow YAML file.

Example:

```yaml
id: summarize-issue
title: Summarize Issue
description: Produce a concise issue summary for a developer joining the work.
type: prompt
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

Place it in:

- bundled defaults: `.cmsis-dev/workflows/` in the extension project,
- or workspace override: `<repo>/.cmsis-dev/workflows/`.

No `package.json` command wiring is required. The action appears automatically after reload or refresh.

### Add a new context source

Add a new `WorkflowInputDefinition.type`, then implement three pieces:

1. schema validation in `workflowSchema.ts` and `.cmsis-dev/workflow.schema.json`
2. input resolution in `promptWorkflow.ts`
3. supplied-value validation and typed-context support in the shared Actions input pipeline, exposed by native-tool discovery

Keep interactive and supplied-input resolution aligned behind the same service. Workflow schema validation still uses `zod`, and registry loading still uses `yaml`.

### Add a new tool or team-shared source

For team-wide actions, the current solution is repository-managed workspace workflows. For organization-wide shared actions outside the extension package, add another workflow loader that reads from a shared source and merges into the registry before workspace overrides.

## Build and Distribution

`npm run compile` compiles the extension. `npm run build:dev` cleans generated output before compiling, and F5 uses that clean build. Run `npm run smoke` after the build for the regression suite; tests mock VS Code, GitHub and model requests and exercise Git in temporary repositories without external credentials.

`npm run package:vsix` invokes the packaging helper and `vscode:prepublish` runs `build:dev`. A new package contains the extension, bundled workflows, and required runtime dependencies, including `yaml` and `zod`. Workspace runs, diagnostics, and development sources are excluded. The clean build prevents deleted entry points from lingering in distribution output.

## Developer Notes

### Where to look

- `src/extension.ts`: extension composition, commands, watchers, native-tool registration
- `src/workflowConfig.ts`: workflow loading, merge rules, normalization, runs path resolution
- `src/workflows/promptWorkflow.ts`: input collection, prompt rendering, backend execution, follow-ups
- `src/actionsService.ts`, `src/actionsTool.ts`, `src/actionChat.ts`: dispatch, validation, tool continuations and one-use chat handoffs
- `src/workflows/createDemo.ts`, `resources/demo_creator.py`: storyboard generation and rendering
- `src/workflowDiagnostics.ts`: workflow schema validation
- `src/githubCore.ts`: shared GitHub API access for Actions context collection
- `src/github.ts`: VS Code-facing GitHub facade and workspace repo discovery
- `src/localGitCore.ts`: shared local git context collection for Actions

### Current MVP constraints

- Workflow templating is string replacement only.
- Standard Chat requires tool invocation support; natural-language tool selection is model-dependent.
- Native Actions execute and persist runs inside VS Code; follow-up writes remain user-directed.
- Actions use the selected model and available history in their calling conversation, including earlier Action results.
- Direct GitHub-hosted workflow registries are not implemented yet.

These are reasonable MVP constraints because they keep the workflow contract stable while leaving the main seams for future growth already visible.
