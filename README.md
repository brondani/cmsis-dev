# CMSIS-Dev (MVP)

CMSIS-Dev brings reusable development workflows into VS Code Chat. Start an **Action** with the current harness and model, inspect its saved result in **Runs**, then choose a **Follow-up** such as committing the reviewed files or drafting a pull request.

**Offline demo:** When a [GitHub release](https://github.com/brondani/CMSIS-Dev/releases) includes **CMSIS-Dev-Demo.zip**, extract the entire archive and open `index.html` in Edge or Chrome. The ZIP includes the walkthrough and chapter guide.

## <img src="docs/images/guide.png" width="19" height="19" alt="">Status

CMSIS-Dev is a minimum viable product, distributed as a VSIX rather than through the Visual Studio Code Marketplace.

## <img src="docs/images/actions.png" width="19" height="19" alt="">Features

- <img src="docs/images/actions.png" width="19" height="19" alt=""> **Actions view**: launch bundled or workspace-specific AI workflows from the CMSIS-Dev activity bar.
- <img src="docs/images/runs.png" width="19" height="19" alt=""> **Runs view**: reopen generated outputs, reasoning logs, metadata, and follow-up actions after a workflow finishes.
- <img src="docs/images/diagnostics.png" width="19" height="19" alt=""> **Chat Diagnostics view**: inspect retained proxy requests by chat session, including timing, reported token usage, and request composition.
- <img src="docs/images/collaboration.png" width="19" height="19" alt=""> **Chat Actions** run in the current conversation and return saved results to it. VS Code provides the **CMSIS-Dev Actions** tool, and Codex sessions that cannot see native VS Code tools can connect through an optional local MCP bridge.
- <img src="docs/images/open-external.png" width="19" height="19" alt=""> **GitHub integration**: fetch pull request, issue, and workflow-run context, then post comments or create draft pull requests when you choose to publish output.
- <img src="docs/images/branch.png" width="19" height="19" alt=""> **Local git integration**: review local and commit-level diffs, draft PR text, and run guided commit/start-work flows from repository state.
- <img src="docs/images/custom.png" width="19" height="19" alt=""> **Workspace workflows**: override or add team-specific workflows under `.cmsis-dev/workflows/`.

## <img src="docs/images/play.png" width="19" height="19" alt="">Getting started

1. In VS Code 1.125 or newer, select **Extensions → … → Install from VSIX** and choose the CMSIS-Dev package.
2. Open a workspace that contains the repository you want to work with.
3. Open a tool-enabled VS Code chat and select your harness and model. For an authenticated Codex installation, [choose Codex and a model](#connect-codex) in Chat. The Codex path needs no CMSIS-Dev provider key for text generation.
4. If no GitHub token is already saved and `GITHUB_TOKEN` is not available to VS Code, choose **GitHub Token** in `CMSIS-Dev: Configure Integrations` so GitHub-backed workflows can fetch issues, pull requests, workflow runs, and publish follow-up actions when requested.
5. If you select a CMSIS-Dev proxy model, you can configure its reasoning effort with `CMSIS-Dev: Set Reasoning Level`.
6. Open the **CMSIS-Dev** activity bar item and select an action from the **Actions** view.
7. Follow the prompts, review the generated markdown output, and use the available follow-up actions when you are ready.

## <img src="docs/images/controls.png" width="19" height="19" alt="">Configure integrations

Actions use the harness, model, and authentication of the calling conversation. Use **Sign in with ChatGPT** for Codex if you are not already authenticated. Set up the Arm OpenAI API Proxy separately if you select a CMSIS-Dev proxy model or use **Transcribe Audio**.

For the Arm proxy, save your personal API key in CMSIS-Dev for the project and network zone where the VS Code extension host runs. Once the key is saved, the extension can use it without the `OPENAI_API_KEY` environment variable.

CMSIS-Dev proxy models and the Arm transcription endpoint work only inside the Arm network. Remote users may need the Arm VPN. For Remote SSH or a dev container, check connectivity from the host running the extension. If the proxy is unavailable, Actions can still use a tool-enabled chat whose model is reachable. Proxy-backed Actions and audio transcription require the proxy connection.

CMSIS-Dev stores provider API keys and GitHub tokens in VS Code SecretStorage instead of plaintext settings, using stable names:

| Credential | Secret key | Environment variable |
| --- | --- | --- |
| GitHub token | `cmsis-dev-github-token` | `GITHUB_TOKEN` |
| Language model provider API key | `cmsis-dev-openai-api-key` | `OPENAI_API_KEY` |

At activation, an existing saved credential takes priority. Credentials saved under older CMSIS-Dev key names are migrated automatically. If a credential is still missing, a nonblank environment variable initializes SecretStorage without prompting. Environment values never overwrite saved credentials. VS Code's extension host must inherit these variables; setting them only in an already-running integrated terminal does not update the extension host's environment.

Desktop VS Code shares these extension-scoped secrets across profiles in the same user-data installation and retains them across extension updates and uninstall/reinstall while the secret store and extension ID (`cmsis-dev.cmsis-dev`) remain intact. This does not synchronize credentials between machines, separate user-data installations, or VS Code distributions, and cannot recover credentials after the secret store is erased.

Clearing a credential removes both its current and legacy secret entries and leaves it unconfigured for the current session. If the environment variable remains set, the next activation imports it again; unset it before restarting VS Code to keep the credential cleared. Explicit **Set** commands still prompt so you can replace an existing credential.

Use `CMSIS-Dev: Configure Integrations` from the Command Palette or CMSIS-Dev **Actions** view toolbar to configure:

- **Language Model Provider**
	- **Configure Proxy URL**: set the OpenAI-compatible `v1` base URL used for `/models` and `/responses`. The default is `https://openai-api-proxy.geo.arm.com/api/providers/openai/v1`.
	- **Set API Key**: store the provider API key in SecretStorage.
	- **Clear API Key**: remove the stored provider API key.
	- **Refresh Models**: fetch the provider model catalog and expose permitted models in the VS Code Chat model picker.
- **GitHub Token**
	- **Set GitHub Token**: store a GitHub personal access token for PR, issue, CI, and publishing workflows.
	- **Clear GitHub Token**: remove the stored GitHub token.

Additional commands and settings:

- `CMSIS-Dev: Refresh Language Model Provider`: refresh permitted CMSIS-Dev proxy models without reopening the integration picker.
- `CMSIS-Dev: Set Reasoning Level`: choose the optional `reasoning.effort` value sent to supported reasoning-capable models.
- `cmsisDev.workflowConfigPath`: workspace workflow directory or YAML file. The default is `.cmsis-dev/workflows`.
- `cmsisDev.reasoningEffort`: optional reasoning-effort value. Empty means no override.
- `cmsisDev.languageModelProvider.baseUrl`: OpenAI-compatible `v1` base URL used by the CMSIS-Dev language model provider.
- `cmsisDev.languageModelProvider.defaultMaxInputTokens`: fallback maximum input token count when the provider model catalog does not report one.
- `cmsisDev.languageModelProvider.defaultMaxOutputTokens`: fallback maximum output token count when the provider model catalog does not report one.

The current chat generates reviews, commit proposals, conflict analyses, and transcription summaries. The configured audio engine produces the diarized transcript.

## <img src="docs/images/diagnostics.png" width="19" height="19" alt="">Chat diagnostics

The **Chat Diagnostics** view groups recent CMSIS-Dev proxy requests by chat session. Open a session to see its request timeline, peak input size, retained input/cached/output totals, and a chat-versus-internal-request breakdown. Cached tokens are part of input; reported reasoning tokens are part of output. Missing usage remains unavailable, and totals marked as partial omit requests without reported usage. These counts are not a price estimate.

With `full` diagnostics, user turns appear as `Prompt #1`, `Prompt #2`, and so on; tool continuations do not advance the number. Saved prompt labels are restored after a restart. New requests continue the numbering when VS Code supplies earlier chat history and the session can be matched unambiguously. The provider does not receive a guaranteed chat ID, so ambiguous continuations may start a new diagnostic session; older snapshots with trimmed history cannot recover the exact count of discarded turns.

`cmsisDev.languageModelProvider.requestDiagnostics` defaults to `metadata`. Metadata includes request timing, status, reported token usage, and outgoing payload sizes, but not the full prompt and response. Select `full` to retain complete request and response JSON (including potentially sensitive prompts, source code, and tool results) and to enable detailed composition inspection. Select `off` to stop capturing new diagnostics. The **Clear Chat Diagnostics** view action deletes the retained workspace history.

The history is stored in `.cmsis-dev/chat-diagnostics/` in the first local workspace folder and restored on reload; when there is no local workspace, complete request files use the extension log directory instead. Set `cmsisDev.languageModelProvider.maxDiagnosticsRequests` (default 50) and `cmsisDev.languageModelProvider.maxDiagnosticsSessions` (default 20) to positive integers to control retention. The request limit also applies to complete request files; reducing either limit trims existing history immediately. The workspace diagnostics directory is Git-ignored by this repository; add an equivalent rule to other repositories before enabling `full` there.

## <img src="docs/images/actions.png" width="19" height="19" alt="">Run workflows

Open **CMSIS-Dev** in the Activity Bar. Launch a workflow from **Actions**; right-click a saved file in **Runs** to continue from that result.

![Expanded CMSIS-Dev Actions outline with all built-in groups and the example custom Action CI First Failure](docs/images/actions-outline.png)

| Group | Actions |
| --- | --- |
| <img src="docs/images/development.png" width="19" height="19" alt=""> **Development** | <img src="docs/images/branch.png" width="19" height="19" alt=""> **Start Work** → <img src="docs/images/review.png" width="19" height="19" alt=""> **Review Changes** → <img src="docs/images/commit-changes.png" width="19" height="19" alt=""> **Commit Changes** → <img src="docs/images/create-pr.png" width="19" height="19" alt=""> **Create PR** |
| <img src="docs/images/investigation.png" width="19" height="19" alt=""> **Investigation** | <img src="docs/images/investigation.png" width="19" height="19" alt=""> **Explain Issue** · <img src="docs/images/investigation.png" width="19" height="19" alt=""> **Explain CI Failure** |
| <img src="docs/images/operations.png" width="19" height="19" alt=""> **Operations** | <img src="docs/images/operations.png" width="19" height="19" alt=""> **Auto Rebase** |
| <img src="docs/images/collaboration.png" width="19" height="19" alt=""> **Collaboration** | <img src="docs/images/inspect.png" width="19" height="19" alt=""> **Review PR** · <img src="docs/images/inspect.png" width="19" height="19" alt=""> **Review Commit** |
| <img src="docs/images/utilities.png" width="19" height="19" alt=""> **Utilities** | <img src="docs/images/microphone.png" width="19" height="19" alt=""> **Transcribe Audio** · <img src="docs/images/camera.png" width="19" height="19" alt=""> **Create Demo** |
| <img src="docs/images/custom.png" width="19" height="19" alt=""> **Custom Actions** | <img src="docs/images/add.png" width="19" height="19" alt=""> [Create a workspace workflow](#create-an-action-workflow). The example above is not bundled. |

Other ways to launch an Action:

- Run `CMSIS-Dev: Run AI Action` from the Command Palette.
- Use SCM **Review Changes**, **Review Commit**, **Start Work**, or **Auto Rebase**.
- Reference **CMSIS-Dev Actions** (`#cmsisDevActions`) in standard Chat with tool invocation enabled.

The Actions view, Command Palette, Source Control, and saved-run Actions send a short message to the current VS Code chat. Prompts and source material are passed through the Actions tool. VS Code keeps the selected harness and model, and version 1.131 and newer also keep your unsent draft and attachments.

Example Chat requests:

- `#cmsisDevActions List available CMSIS-Dev Actions.`
- `#cmsisDevActions Run review-changes for this repository.`
- `#cmsisDevActions Run review-commit for the commits I select.`
- `#cmsisDevActions Run start-work from issue #123.`
- `#cmsisDevActions Run commit-changes and let me review the proposed files and message.`
- `#cmsisDevActions Run plan-next-steps using this saved run.`

Use the tool picker to enable **CMSIS-Dev Actions** in VS Code. In Codex, ask by tool name, for example `Use cmsisDevActions to run start-work for issue #123.` The calling agent handles each generation step and receives the result and saved-run link. [Actions tool contract](DEVELOPMENT.md#actions-tool)

### <img src="docs/images/controls.png" width="19" height="19" alt="">Connect Codex

> **Important:** Select the Codex harness and model before starting a conversation. Switching between Copilot and Codex model providers within an existing conversation can cause a `CodexResumeFailed` error. Start a new chat when changing providers.

If the [Codex extension](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) (`openai.chatgpt`) is installed and you are already authenticated, start here:

1. In **VS Code Chat → New Chat (+)**, open **Session Target** and choose **Codex** before sending the first prompt.
2. Choose a model offered by **Codex** in that session (a Codex proxy model in the Arm setup), **not** a CMSIS-Dev proxy model. Selecting a model alone does not change the harness.
3. Ask: **“Use cmsisDevActions to list available Actions.”** If the catalog appears, you are connected. For native VS Code tool access, skip the MCP setup below.

The calling chat supplies text generation. **Transcribe Audio** additionally uploads the recording to the Arm OpenAI proxy and needs its own [provider key and network access](#configure-integrations). GitHub-backed Actions still require GitHub authentication. Choosing a CMSIS-Dev proxy model is a separate, optional way to use [Chat Diagnostics](#chat-diagnostics).

<details>
<summary>Only if the Actions tool is missing</summary>

Check that CMSIS-Dev is active and the tool is enabled in a tool-capable session. If Codex itself is missing, check [VS Code harness availability](https://code.visualstudio.com/docs/agents/run/agent-harnesses) and [Codex sign-in](https://developers.openai.com/codex/ide/). A standalone Codex client or extension session without native VS Code tools can use the local bridge:

1. In a trusted local workspace, run **CMSIS-Dev: Configure Codex Actions → Copy Codex Configuration**.
2. Add the entry to the workspace’s private `.codex/config.toml`. It contains a bearer token. Never commit it.
3. Run **Developer: Reload Window**, reopen the Codex conversation and repeat the catalog check. Keep the owning window open.

The endpoint is local to that window. New Actions through the bridge request confirmation there. Use **Configure Codex Actions → Disable** to revoke access, then remove the configuration entry. [Codex MCP configuration](https://developers.openai.com/codex/mcp/)

</details>

### <img src="docs/images/collaboration.png" width="19" height="19" alt="">How Actions share chat context

Each Action uses relevant earlier decisions and results from its current conversation. The chat reports the outcome and links to the full result in **Runs** when available. It can also use that link as context for a later Action. New chats start with their own history.

Source Control supplies the selected repository. Saved-run actions can carry a verified Git selection or the selected output. **Execute** and **Fix in Chat** send a short message to the same conversation and let the agent retrieve the current plan or report through the Actions tool.

Start Work, Review Changes, Commit Changes, and Auto Rebase coordinate Git writes within a VS Code window. If one is modifying a checkout, wait for it to finish before starting another there.

When no target is supplied, Actions use a single unambiguous local repository or ask you to select a repository, GitHub item, commit, recording, or saved run. Once the target is known, the Action collects evidence suited to the task:

| Action | Evidence collected |
| --- | --- |
| **Review PR**, **Review Changes**, **Review Commit** | GitHub PR patches, the captured index, or the selected commits respectively, with bounded source and related evidence at the matching revision where available. |
| **Explain Issue**, **Start Work** | GitHub issue details, comments and linked references for the primary issue, plus relevant local source and saved branch context when available. Start Work also includes details of the other selected issues. |
| **Explain CI Failure** | GitHub run metadata, job and step results, and bounded logs for up to three failing jobs. |
| **Create PR**, **Commit Changes** | Create PR uses committed changes and repository PR templates, with a prior local review when its staged snapshot matches the committed tree on that branch. Commit Changes uses the current local changes or the verified staged selection carried by the follow-up. |
| **Auto Rebase**, **Transcribe Audio** | Auto Rebase uses the active branch and the remote’s live default branch, with repository evidence and patches if Git reports conflicts. Transcribe Audio uses the selected recording and its transcript. |
| **Plan Next Steps** | An eligible saved result, including edits if it is open in the editor, and its recorded repository when known. The plan carries that repository into the execution handoff. |

## <img src="docs/images/actions.png" width="19" height="19" alt="">Built-in workflows

### <img src="docs/images/inspect.png" width="19" height="19" alt="">Review Pull Request

Use **Review PR** to select an open pull request in one step (or enter `#123`, `owner/repo#123`, or a GitHub PR URL), fetch pull request metadata and changed files from GitHub, generate a high-confidence review draft, and optionally post it back to the pull request thread.

All three review actions start with the diff. They omit patch contents for recognized sensitive filenames such as `.env` and private key files. When a changed operation raises a question about ordering, shared state or an API contract, CMSIS-Dev gathers bounded, line-numbered excerpts for the reviewer. Findings should explain the trigger, the path through the code and the observable consequence. A mocked guard is not evidence that real scheduling works. Severity follows reachable impact; missing evidence belongs under limitations.

**Review PR** compares the selected base and head SHAs. It searches the head commit in the local Git object store when available and otherwise fetches that commit into a temporary bare repository, including for fork PRs. If the fetch is unavailable, it can still read known paths from GitHub at the selected SHA. Without both SHAs, it reviews the PR diff alone.

The editable draft in `.cmsis-dev/runs/` uses one short paragraph per finding, with 🔴 **High**, 🟠 **Medium**, or 🔵 **Low** priority. Fixes are described in prose. The bundled workflow can request one additional set of source excerpts at the reviewed SHA before saving its findings. **Post Comment** submits one GitHub review after confirmation. Findings with valid anchors appear inline, and the review body holds findings without an inline anchor. Coverage limitations stay in the draft. If the draft has no findings, there is nothing to post. If the reviewed revision changed, run **Review PR** again before posting. The draft also offers **Plan Next Steps**, **Open PR**, and **Open Reasoning**.

### <img src="docs/images/review.png" width="19" height="19" alt="">Review Local Changes

Use **Review Changes** to prepare a coherent staged selection, then review only its staged diff against `HEAD`. A sole tracked change or small text addition is staged automatically. Multiple or partially staged candidates use an AI proposal in VS Code's native multi-select picker, with Git status icons and explicit staging confirmation. You can refine the selection; already staged files are retained, and partially staged files are never silently expanded.

The patch and surrounding source come from the same captured index tree, not later edits. Linked issues, saved Start Work context and earlier findings are background, not proof of current behavior. The reviewer cannot request more files or run tests.

If your workspace contains multiple Git repositories, CMSIS-Dev asks which repository to inspect. To address findings, choose **Plan Next Steps** on the review, then **Execute** on the saved plan. If the reviewed selection is ready as-is, choose **Commit Changes** directly from the review.

### <img src="docs/images/inspect.png" width="19" height="19" alt="">Review Commit

Use **Review Commit** to select one or more recent commits directly or choose manual entry to supply commit SHAs, branch/tag refs, or ranges (such as `main..HEAD`), without changing the branch or index. Each commit is compared with its first parent (root commits with the empty tree); merge reviews explicitly disclose that first-parent scope. Source evidence is pinned to each selected commit. The prompt focuses on concrete risk, impact scenarios, and smallest-fix recommendations. Use **Plan Next Steps** to turn confirmed findings into a plan.

### <img src="docs/images/create-pr.png" width="19" height="19" alt="">Create Pull Request

Use **Create PR** to draft a pull request title and body from committed branch changes against the default branch; staged, unstaged, and untracked changes are not included.

CMSIS-Dev reads that committed diff, repository pull request templates, and the latest matching **Review Changes** output when available. After generation, **Submit PR** asks for confirmation, creates or uses a branch, pushes it to `origin`, creates a GitHub draft pull request, and opens it in the browser.

### <img src="docs/images/commit-changes.png" width="19" height="19" alt="">Commit Changes

Use **Commit Changes** in the Actions view, Command Palette, **Run AI Action** picker, or request `commit-changes` through `#cmsisDevActions` to actually create a local commit:

1. Choose a repository when the workspace contains several. A trusted workspace and an existing commit on an attached local branch are required; conflicts, in-progress Git operations, and changed submodules are refused.
2. AI proposes a related set of staged, unstaged and nonignored untracked files, using changes against `HEAD` (not already-committed default-branch differences). Git-ignored files, saved-run directories, and CMSIS-Dev chat diagnostics are excluded. These generated directories are also excluded from review-change detection, so the Action's own model diagnostics do not interrupt it. File contents and excerpts are sent to the selected model.
3. Review and edit the file selection. **Selected files are committed in full**, including unstaged edits to partially staged files. Selecting only some hunks is not supported. Renames appear as old/new paths; select both to include the whole rename. Unselected staged files remain staged, and unselected working-tree changes are preserved.
4. Review/edit the proposed simple one-line message (at most 72 characters), then explicitly confirm the repository, branch, files and message.
5. The Action stages the selected files, runs normal Git hooks, and commits to the active local branch. It never pushes, switches branches, amends, or bypasses hooks. A receipt records the commit hash and selected files and exposes **Create PR** and **Review Commit** follow-ups so you can immediately draft a pull request or inspect the new commit.

A branch/index/file change outside the excluded generated directories during review aborts the Action so you can review again; the error identifies the changed branch, commit, staging, or file paths. Cancellation before Git writes leaves the repository untouched; after Git starts, the Action waits for its result rather than hiding a successful commit as cancelled. If a hook/commit fails, selected new files may remain staged; the error makes that explicit and does not reset existing staging. Keep Git author identity and any signing setup configured normally. Large diffs are excerpted for AI selection; selection review is always required. The interactive Action does not accept supplied workflow inputs or arbitrary saved-run context, and neither these nor additional instructions can bypass confirmation.

The **Commit Changes** follow-up on **Review Changes** instead carries the reviewed staged selection. It commits those index blobs through a temporary private index, not later unstaged edits, and preserves unrelated staging. Changed branch, `HEAD`, or selected staged entries require another review. Normal hooks still run; if they change the committed tree, the receipt warns that the existing local commit needs re-review. The subject and final confirmation are still required. The separate **Commit Message** Action has been removed; VS Code SCM already provides message generation.

### <img src="docs/images/branch.png" width="19" height="19" alt="">Start Work

Use **Start Work** to choose the affected workspace checkouts and one or more open GitHub issues. You can also enter issue URLs/numbers and supplementary HTTPS references. Accept or edit the suggested branch name:

| Work | Suggested branch |
| --- | --- |
| One issue | `issue/42-fix-startup` |
| Related issues in one repository | `issues/42-57-fix-startup` |
| Across repositories | `issue/owner/repo/42-fix-startup` in every selected checkout |

The first issue supplies the title and coordinates cross-repository work. Each selected checkout branches from its own freshly fetched remote `main` (falling back to its default branch or `master`), without upstream tracking or pushing. Clean checkouts proceed without a stash prompt or a second branch confirmation.

If local changes exist, it offers **Stash and Continue** (including untracked, not ignored files) or **Continue Without Stashing**. The stash is retained and is **not restored automatically**. In-progress Git operations and conflicts are refused. After branch creation, **Explain Issue** combines the primary issue’s comments and linked references with summaries of the selected issues, supplementary links, and bounded source, tests, and documentation from the primary checkout’s `HEAD`. It distinguishes supported conclusions from hypotheses and unverified URLs. One timestamp-named **Start Work** run saves the generated explanation, not a duplicate of the issue. Choose **Plan Next Steps** to generate a plan, then **Execute** to implement it. If explanation generation fails or is cancelled, the created branch remains and a notification explains how to retry; no incomplete issue-copy run is saved. Saved branch context supplies parent issues to later local/PR reviews.

### <img src="docs/images/operations.png" width="19" height="19" alt="">Auto Rebase

Use **Auto Rebase** to bring your feature branch up to date with the remote’s current default branch while you still have local edits. It combines stashing, fetching, rebasing, and restoring your work in one action, and attempts to resolve supported conflicts along the way. For example, if `feature/foo` tracks `origin/feature/foo` and `origin` defaults to `main`, VS Code’s **Pull (Rebase)** pulls from `origin/feature/foo`. **Auto Rebase** fetches `origin/main` and rebases `feature/foo` onto it. Choose VS Code’s **Git: Rebase…** when you want to select a specific base branch.

Run it from Actions, Source Control, the Command Palette, or `#cmsisDevActions` (`auto-rebase`). It asks which repository or remote to use when there are multiple choices. The Action checks the remote’s live HEAD. If the remote does not advertise a default, it tries an advertised `main`, then `master`. If it cannot determine a base, it stops with a configuration error. It preserves merge topology and keeps the original tip under `refs/cmsis-dev/auto-rebase/...` when a rebase is needed. The operation stays local after fetching. Chat tool approval still applies when invoked from Chat.

The automatic stash saves changed tracked files and untracked project files. Ignored files and untracked CMSIS-Dev run output and diagnostics stay in place. Auto Rebase stops before replay if Git could overwrite them. If Auto Rebase finds a separate, untracked Git checkout inside the repository, move that checkout outside the repository before retrying. For changed submodules, handle the changes in the submodule and any pending Git link update in the parent first. After the rebase completes, the Action reapplies the exact stash, preserving the staged/unstaged distinction with `--index` where possible. Clean and already-up-to-date cases finish without model generation. The original stash stays available as a recovery copy. Detached HEAD and in-progress Git operations are refused. Intentionally empty and already-applied commits are retained. Concurrent index or nonignored worktree changes stop automatic conflict writes without overwriting new work.

For conflicts, the selected model receives bounded, revision-pinned source, callers, tests, saved parent issues and replay/stash patches. It resolves supported text modify/modify, add/add and modify/delete conflicts autonomously when evidence supports the combined intent. It can request specific additional repository files for one more investigation before deferring. During rebase, **ours** means upstream/current replay base, and **theirs** means the commit being replayed. For unresolved conflicts, **Continue Rebase in Chat** appears in the VS Code notification for an Action launched from the UI and submits the receipt to the current chat. Use Agent mode when the follow-up needs to run Git commands. Unsupported, sensitive or genuinely ambiguous conflicts remain in place; no commits are skipped and no automatic reset/abort is performed. Cancellation and ordinary operational errors do not start a recovery chat. A failed fetch restores saved work automatically when the branch is still unchanged and safe to restore.

Stash conflicts use the same contextual resolution. **Ours** is the rebased branch and **theirs** is the stashed local work. The receipt reports whether Git preserved staging. For unresolved restoration, use **Continue Rebase in Chat** to resolve the remaining conflicts while keeping local work uncommitted and the recovery stash intact. Native tool runs return recovery details to the calling conversation. You can also continue manually from the receipt and current Git state.

Completion messages are short; receipts retain the phase, original/upstream tips, recovery ref, exact stash, restoration status, model rationale and limitations. Local changes remain stashed while a rebase is pending. The Action does not run project tests automatically; validate the result before pushing.

Both guarded Actions ship editable workflow definitions in `.cmsis-dev/workflows/start-work.yml` and `.cmsis-dev/workflows/auto-rebase.yml`. Their IDs, types and input contracts route to native safety handlers, not arbitrary prompt execution.

### <img src="docs/images/microphone.png" width="19" height="19" alt="">Transcribe Audio or Video

Use **Transcribe Audio** from the Actions view, **Run AI Action** picker, or Command Palette, or ask `#cmsisDevActions Run transcribe-audio` in tool-enabled standard Chat to select a workspace recording and save a diarized transcript with an executive summary. There is no separate transcription Chat tool. The shared Actions tool asks for confirmation before opening the picker.

The audio upload uses the configured transcription endpoint (the Arm OpenAI API Proxy by default) and requires its API key. The executive summary uses the current chat.

The bundled [transcribe-audio.yml](.cmsis-dev/workflows/transcribe-audio.yml) follows the same catalog and workspace-override rules as other Actions. Customize its title, description, and `promptTemplate` to control the report's executive-summary body; keep `id: transcribe-audio`, `type: transcribe-audio`, and `inputs: []`. The template receives `{{transcript}}` for each transcript section and `{{sectionSummaries}}` when combining a long recording's chronological section summaries (the other variable is empty). Keep both placeholders and instructions for both stages. Recording usage and the full diarized transcript are added separately, so the model cannot alter them. Older overrides without a nonempty template inherit the bundled prompt. The native handler still selects media interactively and does not accept supplied workflow inputs/instructions. New saved runs use the `transcribe-audio` ID, a timestamped filename, and the configured title; existing recordings and runs are untouched.

Audio and video are converted to temporary mono 16 kHz MP3 chunks of up to three minutes, with 10 seconds of overlap to retain boundary context. Temporary media is removed after the workflow completes or is canceled.

FFmpeg and FFprobe are used when transcribing. If either is unavailable, CMSIS-Dev asks before downloading portable copies into its extension storage using npm (Windows, macOS, and Linux); declining cancels the transcription without installing anything. An npm installation is required for the optional download, or you can install both tools on `PATH` yourself. Chunks are transcribed in order so each request can use references gathered from earlier speakers (up to four); matching overlap utterances also helps carry labels across chunks. The progress notification advances only when a chunk is complete. Speaker matching can still be imperfect when the provider does not recognize a reference or there is no matching utterance at a boundary. Transcript sections may be summarized up to three at a time.

The saved run shows the original recording duration, elapsed transcription processing time (including media preparation and cleanup, but not executive-summary generation), and input/output transcription tokens when reported by the provider. Executive-summary model usage is not included.

### <img src="docs/images/camera.png" width="19" height="19" alt="">Create Demo

Use **Create Demo** under **Utilities** or in the Command Palette to storyboard a user-facing task. Create Demo pins a Git revision before drafting the storyboard. The selected Chat model uses the PR and its linked issues, the revision’s diff, and the commands available in the chosen editor.

The first picker shows **GitHub pull requests**, **Local or remote generated VSIX**, and **Demo brief**. After you confirm, Create Demo opens the selected inputs in this order.

1. **GitHub pull requests** lists open PRs and the ten most recently closed PRs. You can also enter PR numbers, `owner/repo#number` references, or GitHub PR URLs. The storyboard uses their descriptions, changed files, and referenced issues, including available issue descriptions and recent comments.
2. **Local or remote generated VSIX** accepts a local `.vsix` path, a direct HTTPS download URL, or a GitHub Actions artifact URL. The picker puts Linux artifacts for the selected PRs first. Deselect VSIX, choose **Use VS Code without a VSIX**, or leave the VSIX path blank to use the container’s VS Code workbench. That mode can show built-in editor tasks and committed workspace material. Downloads use the configured GitHub token or existing GitHub CLI login.
3. **Demo brief** opens a file picker without an extension filter. Choose one or more UTF-8 or UTF-16 text files, including files outside the workspace. Describe the audience and the task to demonstrate. GitHub issue and PR references, readable public HTTPS pages, and text files linked relative to each brief or repository can supply more context. Use angle brackets around paths that contain spaces, as in `[Release notes](<release notes.txt>)`. The run receipt identifies references that could not be read, and long sources are excerpted.

An explicit commit, PR, or ref comparison pins the recording revision. An Actions artifact must match that revision. With no explicit revision, an Actions artifact pins its build commit. For a local VSIX or direct download, Create Demo uses the head and comparison diff of a single related PR in the selected repository. If several PRs qualify, the editor asks which one to demonstrate. With no candidate PR, the recording uses `HEAD`. Use a VSIX built for the chosen revision when supplying a local package or direct download.

Create Demo uses local Git objects when available. For a GitHub repository, missing commits or shallow history are fetched into a temporary bare repository without switching branches or writing to the working checkout. You can also start from a regular local workspace folder with a GitHub Actions artifact URL, a qualified PR, or a GitHub repository. The saved run shows the pinned revision and diff base. Subsequent renders can fetch the same pinned revision from GitHub if a local copy is unavailable.

Create Demo uses a bounded sample of literal UI labels from the pinned revision when drafting VSIX scenes. A saved storyboard is a draft, not proof that its commands reach those controls. Review its title, command or view IDs, optional workspace files and clicks, and the complete text that first becomes visible after each action. Use `"input": {"text": "example"}` on a scene to type into a Quick Pick or Input Box before its clicks. Add `"submit": true` inside `input` when typing should end with Enter. Set `pauseAfter` to hold the result after narration, or add a top-level `pronunciations` map such as `{"CMSIS": "see am sees"}` to control how words are spoken.

For source inspection in the VS Code workbench, use `"source": {"file": "src/example.cpp", "line": 42, "contains": "runTest();"}` in place of `expected`. The renderer verifies the active file, visible line, and line contents. Quick Open also checks that the cursor reached the requested line. Saved Quick Open scenes with a submitted `file:line` input use their existing `expected` text as the source snippet.

**Render Demo Video** first runs every scene without narration or video in an isolated offline editor. Clicks and assertions prefer exact labels. If there is no exact match, one visible label may add a parenthetical qualifier or differ by a trailing ellipsis: for example, `Export` can match `Export…`. Two qualifying choices are ambiguous; specify the full label. An explicitly requested version is never replaced with a different version. The same rules apply to workbench and webview text and to choices in a native dropdown.

After preflight, the renderer starts from a fresh copy of the pinned workspace and editor profile. It checks the results again and rejects a different label from the one verified in preflight. Recordings use 1080p video at 30 fps, a spoken title card, visible cursor movement and click highlights, normalized narration, and a closing zoom out and fade. Use a Linux x64 extension and commands that can run offline. Runs with a VSIX retain the package for rerendering.

Install Git and Python 3.10 or later. CMSIS-Dev downloads the pinned [Demo Creator release](https://github.com/brondani/demo-creator/releases/tag/v0.0.1) on first use, verifies its SHA-256, and caches it in extension storage. To render, start Docker in Linux container mode or use rootless Podman on Linux. The first render pulls the release’s digest-pinned Linux amd64 image if needed. Later renders reuse it. The container needs AVX2 for narration.

Both modes use a verified Microsoft VS Code 1.125.0 download for Linux x64. The recorder opens files and commands through the visible UI. Without a VSIX it uses built-in editor shortcuts; with a VSIX it resolves the command or view label from the activated extension.

For advanced VSIX scenes, you can edit the saved JSON to use [Demo Creator’s structured actions](https://github.com/brondani/demo-creator/blob/v0.0.1/README.md) and contributed settings. A sequence starts with a command and each scene ends with an `expect` assertion. Use a `webview` anchor inside the target frame. These exact checks are separate from the simple `clicks` and `expected` format.

For **Arm CMSIS Solution** recordings, name the board or device in the storyboard. At render time CMSIS-Dev reads installed pack descriptions from `cmsis-csolution.environmentVariables.CMSIS_PACK_ROOT`, the host `CMSIS_PACK_ROOT`, or the platform default pack directory (in that order). It copies matching board and device packs, including packs for mounted devices, into a temporary catalog. Preflight and recording use the same snapshot with web services disabled; neither gets a host mount or a network connection. If hardware is missing, check the installed pack versions and the staged pack list in the scene report. No packs are downloaded.

Open the storyboard link in Chat or choose **Open Demo Storyboard** on the saved run, review and save the JSON, then select **Render Demo Video** on the run. Demo-creator validates the storyboard and renders a narrated `.webm` beside it using the recorded Git revision. Canceling draft generation discards the result once demo-creator finishes cleaning up. Storyboards and videos follow the same retention limit as their saved runs.

The run page records the latest render result. On success it links to the video. On failure it shows the error and links to the previous video if one is available. For both editor modes, scene failures can link to a screenshot and a report with the failing phase, command, expected result, similar visible labels grouped by frame, and editor location. Suggested labels do not count as matches. **Open Demo Video** opens the local WebM in VS Code's video preview.

Render Demo Video works on a temporary copy. On a scene validation failure, it uses the observed UI or source location to correct the storyboard and runs preflight again from the beginning. For example, text already visible in a preview can be checked in the newly populated named control using `expectedIn`. When consecutive scenes explain a single transition, verifyFrom ties the result to the start of that interaction. Each scene still runs with its original checks. For other label failures the Follow Up can ask an available VS Code chat model for a correction based on the failing scene and visible labels. It does not add commands or record an unverified scene. After success it saves the repaired storyboard and lists the corrections on the run page. If it cannot make progress or a prerequisite is unavailable, the original storyboard and previous video are preserved.

You can paste an HTTPS URL directly into the VSIX build picker and press Enter. Download URLs need not contain a filename. Google result redirects and public Drive file-sharing links are supported; a login page or other HTML page is not a VSIX. For private files that require a browser session, download the file and select its local path.

Rerender a saved VSIX storyboard to apply the updated video treatment. For keyboard entry in a saved scene, add its `input` field before rerendering.

When calling `create-demo` from Chat, pass a PR reference in `inputs.pullRequest`, an optional package path or URL in `inputs.vsix`, and a repository-relative brief path in `inputs.briefFile`. A PR pins its head revision. For a different revision, supply `commit` or both `base` and `head`. Use `githubRepository` for a GitHub repository given as `owner/repo` or its HTTPS URL, or `rootPath` to identify a workspace checkout. The action also accepts `contextFiles`, `urls`, and `additionalInstructions`.

### <img src="docs/images/investigation.png" width="19" height="19" alt="">Explain Issue

Use **Explain Issue** to turn a GitHub issue into an onboarding-oriented explanation.

Select an open issue directly from the workspace repository in one step, or choose manual entry to supply `#123`, `owner/repo#123`, or a GitHub issue URL. CMSIS-Dev fetches issue metadata, comments, best-effort linked references, and bounded local repository evidence before generating the explanation. Follow-ups include **Start Work** (which creates the issue branch directly without re-selecting the issue or re-running the explanation), **Plan Next Steps**, **Open Issue**, and **Open Reasoning**.

### <img src="docs/images/investigation.png" width="19" height="19" alt="">Explain CI Failure

Use **Explain CI Failure** to summarize why a GitHub Actions workflow run is failing.

If no run is supplied, select a recent failed run or paste a GitHub Actions run URL. Manual entry also accepts `owner/repo#runId`, or a bare run ID for a workspace repository. Supplying a run up front skips the picker. Once a run is selected, CMSIS-Dev fetches its metadata, failing jobs, and relevant log excerpts before generating the explanation, and exposes **Plan Next Steps**, **Open Workflow Run**, and **Open Reasoning**.

### <img src="docs/images/plan-next-steps.png" width="19" height="19" alt="">Plan Next Steps and Execute (follow-ups)

**Plan Next Steps** is a follow-up, not a standalone Action. Select an eligible saved review, issue explanation, Start Work result, or CI analysis in **Runs**, or open it in the editor, then choose **Plan Next Steps**. Through `#cmsisDevActions`, supply that output's local file URI as `runOutputUri`.

Choose **Execute** (play icon) on the saved plan. The current chat receives a short implementation request with its selected model and mode. The agent retrieves the plan, including unsaved edits at launch time, through **CMSIS-Dev Actions**. The full text is available in the saved plan and through the tool details.

## <img src="docs/images/runs.png" width="19" height="19" alt="">Outputs and follow-up actions

Workflow outputs are saved under `.cmsis-dev/runs/` in the current workspace. PR-related outputs include the pull request number in the filename when available, for example `review-pr-pr-123-<timestamp>.md`.

`cmsisDev.maxRetainedRuns` controls how many recent workflow runs are kept (default 10, minimum 1). On startup, after saving a run, or when the setting changes, older outputs and their related files are removed from disk.

Each run can also include sidecar files:

- `<output>.reasoning.md`
- `<output>.meta.json`

The visible Markdown output is the editable source used by publishing actions. **Post Comment** formats the current findings for GitHub, and **Submit PR** reads the current draft for the pull request title and body. Edit the draft before confirming publication.

Right-click a result in **Runs**. Available commands depend on its workflow and saved context. Many also appear in the editor title bar. A draft is not published until you confirm.

| Follow-up | When to use it |
| --- | --- |
| <img src="docs/images/open-reasoning.png" width="19" height="19" alt=""> **Open Reasoning** | Inspect saved prompts and run details when available. |
| <img src="docs/images/plan-next-steps.png" width="19" height="19" alt=""> **Plan Next Steps** | Turn an issue explanation, Start Work result, review or CI analysis into a plan. |
| <img src="docs/images/execute-in-chat.png" width="19" height="19" alt=""> **Execute** | Send the current plan to the active chat for implementation. |
| <img src="docs/images/start-work.png" width="19" height="19" alt=""> **Start Work** | Create the branch from Explain Issue without repeating the explanation. |
| <img src="docs/images/open-external.png" width="19" height="19" alt=""> **Open Issue** | Open the source issue from the explanation. |
| <img src="docs/images/open-external.png" width="19" height="19" alt=""> **Open PR** | Open the reviewed pull request. |
| <img src="docs/images/open-external.png" width="19" height="19" alt=""> **Open Workflow Run** | Check the GitHub Actions job behind a failure analysis. |
| <img src="docs/images/post-comment.png" width="19" height="19" alt=""> **Post Comment** | Confirm a review against the same PR revision. |
| <img src="docs/images/commit-changes.png" width="19" height="19" alt=""> **Commit Changes** | Commit the reviewed index entries from Review Changes. |
| <img src="docs/images/review-commit.png" width="19" height="19" alt=""> **Review Commit** | Review the hash recorded in a commit receipt. |
| <img src="docs/images/create-pr.png" width="19" height="19" alt=""> **Create PR** | Draft from committed changes after Commit Changes. |
| <img src="docs/images/submit-pr.png" width="19" height="19" alt=""> **Submit PR** | Confirm publication of a draft pull request. |
| <img src="docs/images/storyboard.png" width="19" height="19" alt=""> **Open Demo Storyboard** | Inspect and edit the saved JSON before rendering. |
| <img src="docs/images/record.png" width="19" height="19" alt=""> **Render Demo Video** | Verify and record the saved storyboard. |
| <img src="docs/images/play.png" width="19" height="19" alt=""> **Open Demo Video** | Play the local WebM when available. |

<img src="docs/images/operations.png" width="19" height="19" alt=""> **Continue Rebase in Chat** is offered in the notification for unresolved UI-launched rebases. <img src="docs/images/fix-in-chat.png" width="19" height="19" alt=""> **Fix in Chat** remains available for legacy Chat-only keybindings, not as a general Runs command.

## <img src="docs/images/custom.png" width="19" height="19" alt="">Workspace workflows

CMSIS-Dev ships with bundled workflows and can load workspace-specific workflows from `.cmsis-dev/workflows/`.

Use `CMSIS-Dev: Create Workflow Overrides` to create editable workspace copies of the bundled workflows. After adding or changing a workflow file, refresh the **Workflows** view or reload VS Code.

Workspace workflows can override bundled workflows with the same workflow id or add new actions for a repository or team. See [DEVELOPMENT.md](DEVELOPMENT.md) for workflow schema and placeholder reference material.

### <img src="docs/images/add.png" width="19" height="19" alt="">Create an Action workflow

Choose **+** in the CMSIS-Dev **Actions** toolbar or run **CMSIS-Dev: Create Action Workflow** from the Command Palette. The creator asks for a name, a stable Action ID, and a short description of when to use it. Then select the inputs it needs at run time, describe what the model should do and return, and choose the follow-ups to offer on the saved result.

For example, select **GitHub Actions run**, ask for the first actionable failure with log evidence and proposed next steps, and choose **Open Workflow Run** and **Open Reasoning**. The generated prompt includes the run metadata and log placeholders. When someone runs the Action, CMSIS-Dev collects the actual run and logs through the same provider as the bundled CI Action.

Review the summary and choose **Save Action**. CMSIS-Dev saves and opens the editable YAML in the configured workspace location. With the default directory, it creates `.cmsis-dev/workflows/<action-id>.yml`. If the setting points to a YAML file, it adds the workflow there. The Action appears under **Custom Actions** immediately and is available in **Run AI Action** and through `#cmsisDevActions` by its ID. The follow-up picker offers choices supported by the selected inputs. Publishing a PR comment still requires confirmation at run time.

## <img src="docs/images/guide.png" width="19" height="19" alt="">Migration from removed interfaces

Use **CMSIS-Dev Actions** in a tool-enabled chat, or select an Action from the Actions view. This replaces the former `@cmsisdev` and `@cmsis-actions` participants, the old bundled MCP server, and the CLI. Existing saved runs, workflow overrides, and Chat-only follow-up keybindings still work.

## <img src="docs/images/guide.png" width="19" height="19" alt="">More information

- Contributor and packaging notes: [DEVELOPMENT.md](DEVELOPMENT.md)
