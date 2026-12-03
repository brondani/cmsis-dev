# Plan: replace legacy entry points with a native Actions tool

> **Historical migration plan, not a setup guide.** The verification record and proposed interfaces below describe the migration at the time. Today, UI launches use ordinary chat turns and one-use IDs. The native tool and optional local Codex MCP bridge share the same Actions service. **Execute** retrieves plan text via `read-handoff`, not a file attachment. See the [current architecture](architecture.md#native-actions-tool-and-shared-service) and [setup instructions](../README.md#connect-codex).

## Goal and scope

Remove CMSIS-Dev's Chat Participant, participant slash commands, bundled MCP server, and prompt-rendering CLI. Keep CMSIS-Dev Actions callable from standard VS Code Chat through a native language-model tool, without a participant mention or an MCP process.

## Implementation status at migration

The code migration is implemented: the native `cmsisDevActions` tool and shared [Actions service](../src/actionsService.ts) replace the participant, bundled MCP server, and CLI. UI commands execute Actions directly; YAML-backed Transcribe Audio uses the same catalog and service through the sole shared Actions tool. Legacy runtime sources, contributions, dependencies, and build scripts are removed. Existing command IDs, provider/diagnostics features, workflow overrides, saved runs, and explicit follow-ups are retained.

Automated verification covers the tool contract, actual bundled/workspace catalog merging and live overrides, typed inputs, local Git context, selected-run continuation, SCM population, persistence, cancellation, concurrency, audio compatibility, and removed runtime artifacts. The migration has passed a clean build and the Node regression suite. Packaging and extension-host verification are recorded below; automated mocks do not prove standard Chat invocation.

The sections below retain the implementation plan and its acceptance criteria. References to removed modules are historical paths, not supported interfaces.

Preserve:

- Bundled workflows, workspace overrides, registry merge rules, workflow validation, and the Workflows view.
- Actions, Runs, SCM entry points, saved output/reasoning/metadata, retention, and explicit follow-up actions.
- The CMSIS-Dev language-model provider and Chat Diagnostics. These are not the Chat Participant.
- Audio transcription as a shared Action, its existing Command Palette command, confirmation, optional media-tool installation, and temporary-file cleanup. The standalone transcription tool is removed.
- Existing saved runs and workspace configuration. Do not delete user data as part of migration.

Remove only this repository's MCP implementation, not support for unrelated MCP servers in VS Code.

## Pre-migration dependencies

This table records the original dependency map; removed entry points are historical.

| Surface | Pre-migration implementation | Required replacement |
| --- | --- | --- |
| Actions view and generic action command | [actionsProvider.ts](../src/actionsProvider.ts), [extension.ts](../src/extension.ts) call `openWorkflowInChat` | Shared Actions dispatcher; no participant routing |
| SCM Commit Message / Review Changes | [extension.ts](../src/extension.ts) opens participant requests | Preserve workflow selection and SCM input population through the dispatcher |
| Runs: Plan Next Steps | [extension.ts](../src/extension.ts) passes a saved-output URI into participant state | Explicit invocation-scoped saved-output context |
| Chat workflow execution | Former `src/chatParticipant.ts` invoked `runPromptWorkflowInChat` | Native tool adapter calling the dispatcher |
| Audio transcription | [extension.ts](../src/extension.ts) originally registered a standalone transcription tool | Replace it with the YAML-backed shared Action; preserve the Command Palette command and transcription handler |
| MCP runtime | Former `src/mcp/server.ts`, child-process startup/disposal in [extension.ts](../src/extension.ts) | Delete after the replacement entry point is verified |
| CLI | Former `src/cli.ts`, package `bin` | Delete; no replacement terminal interface in this scope |
| Non-interactive context resolver | Former `src/workflowContextResolverCore.ts` imported by CLI/MCP | Retain/refactor only the portions used by native-tool inputs; otherwise delete |

## Proposed target architecture

```text
Actions view / Command Palette / SCM / Runs commands
                         |
                         v
                Shared Actions service <--- Native Actions tool <--- Standard Chat
                         |
             Workflow registry and context collection
                         |
           Model execution / audio transcription
                         |
        Saved runs, reasoning, metadata, and follow-ups
```

Use one public Actions entry tool rather than registering a static tool for every workflow. Resolve workflow IDs against the effective registry at invocation time so workspace overrides and custom workflows remain usable without manifest regeneration.

Keep UI commands thin and deterministic: invoke the same service directly rather than depending on the chat model to decide whether to run a tool. Native chat invocation returns the result to the existing conversation; it must not open a second chat or invoke itself recursively.

### Proposed native tool contract

Declare `cmsisDevActions` in `contributes.languageModelTools` in [package.json](../package.json) and register it with `vscode.lm.registerTool`. Proposed display name: **CMSIS-Dev Actions**; prompt reference: `#cmsisDevActions`; set `canBeReferencedInPrompt` to `true`.

| Input | Purpose |
| --- | --- |
| `operation` | `list` or `run`; discovery must not execute a workflow |
| `actionId` | Required for `run`; workflow ID, or reserved built-in `transcribe-audio` |
| `inputs` | Optional values keyed by workflow input ID, including typed GitHub/local-repository context where supported |
| `additionalInstructions` | Extra instructions appended through the existing prompt builder |
| `runOutputUri` | Optional existing saved output for Plan Next Steps |

Contract details:

- `list` returns available IDs, titles, descriptions, required input definitions, and context requirements, including transcription and workspace-defined workflows.
- `run` resolves the current definition, validates values against its inputs, and asks interactively only for unresolved required context. Unknown IDs return a helpful error/catalog, not a guessed action.
- Guard the transcription YAML contract: exact `id: transcribe-audio`, `type: transcribe-audio`, and `inputs: []`, with no prompt template required. Allow presentation overrides, reject incompatible type/input definitions, and keep zero-input support exclusive to this native Action.
- Keep additional instructions separate from resolved context; do not accept arbitrary placeholder overrides that bypass context collection.
- Return a consistent result containing status (`completed`, `cancelled`, or `failed`), action ID, generated output or a bounded excerpt, saved-output URI, and available follow-ups. Respect the tool token budget and link to the full saved result when needed.
- Keep credentials in existing secret storage/authentication paths. Do not add GitHub tokens or API keys to tool arguments or returned results.
- `prepareInvocation` is side-effect-free. Execution preparation describes generation, file writes, and any external model/audio requests; it requests confirmation where appropriate. Catalog discovery needs no confirmation.
- Use the invocation cancellation token throughout context collection, network/model requests, transcription where supported, and output persistence. Cancellation must not be reported as success or leave partial runs/transient files behind.
- Do not expose commit, push, PR submission, or comment posting as automatically executed follow-ups. Preserve their existing explicit commands and confirmation boundaries.

Transcribe Audio is declared in [transcribe-audio.yml](../.cmsis-dev/workflows/transcribe-audio.yml) and dispatched through the same service, Tree/picker, and `cmsisDevActions` tool as other Actions. Its interactive recording picker, confirmed optional media-tool installation, cancellation, and cleanup remain native. The Command Palette command is retained; the standalone transcription tool contribution, registration, and adapter are removed.

### Model-selection constraint and proposed policy

The current participant receives `ChatRequest.model`. The stable native tool invocation API available to this repository exposes input, cancellation, and tokenization options, but not that model. Do not treat `toolInvocationToken` as a model identifier or inspect private VS Code state to recover it.

Proposed policy: execute prompt workflows with the existing CMSIS-Dev model resolver, report the actual model in the result and saved metadata, and explain that it can differ from the standard chat model. If exact chat-selected-model parity is mandatory, resolve that requirement before implementation; do not silently promise parity or replace completed, persisted Actions with prompt-only rendering.

The new native tool is intended for standard Chat with tool invocation enabled, including Agent mode. Natural-language tool selection is model-dependent; an explicit tool reference makes the entry point discoverable. Do not promise automatic execution in chat modes that do not support tools.

## Implementation sequence

### 1. Establish behavior coverage and finalize the contract

Before removal:

- Cover bundled and custom workflow discovery, installed/workspace precedence, context resolution, prompt rendering, and run-output context.
- Capture existing command behavior: SCM commit-message population, local-change review, Plan Next Steps with a selected run, saved outputs, run refresh, and follow-up availability.
- Confirm the proposed model policy and UI behavior change: UI actions execute directly and show saved results; chat invocation displays results in the current conversation. Rename visible **Run AI Action in Chat** text if it no longer opens Chat.
- Keep existing command IDs as compatibility aliases where their underlying Actions remain supported; remove participant IDs and slash-command contributions outright.

Deliverable: executable regression coverage and an agreed native tool/UI contract, without deleting existing entry points.

### 2. Extract a shared Actions execution service

Refactor [promptWorkflow.ts](../src/workflows/promptWorkflow.ts) and the relevant orchestration formerly in `src/chatParticipant.ts`:

- Separate input/context collection, model execution, persistence, and follow-up metadata from chat-response rendering and UI-only effects.
- Introduce a shared dispatcher for workflow Actions and transcription. Use explicit per-invocation options/results instead of the global `pendingChatRun` slot.
- Preserve additional instructions, selected saved-output context, parsing of commit/PR drafts, retention, and run refresh.
- Move SCM commit-message formatting/population into reusable command orchestration so deleting the participant does not lose it.
- Adapt existing interactive input collection to accept validated supplied inputs. Reuse/refactor the former `src/workflowContextResolverCore.ts` only if it is the chosen implementation; do not retain CLI-specific argument naming or a second unused context pipeline.
- Propagate cancellation and handle concurrent invocations without cross-contaminating workflow selection, run context, or SCM options.
- Consolidate or remove participant-specific names/types such as `PromptWorkflowChatOptions` and `runPromptWorkflowInChat` once callers migrate. Avoid retaining two near-identical runners.

Deliverable: one reusable Actions path with participant behavior still covered during the transition.

### 3. Add and verify the native Actions tool

- Add the static tool declaration and input schema to [package.json](../package.json).
- Put the adapter in a dedicated module, register/dispose it from [extension.ts](../src/extension.ts), and use the shared service rather than duplicating workflow logic.
- Implement `list` and `run`, runtime validation, invocation/confirmation messages, cancellation, bounded output, and actionable failures.
- Keep discovery synchronized with workflow-file changes by querying the registry for each invocation.
- Return useful text and saved-output references to standard Chat; do not depend on participant response buttons.
- Verify explicit `#cmsisDevActions` use and natural-language invocation in a tool-enabled standard chat before removing the participant.

Deliverable: all Actions reachable without `@cmsisdev`, slash commands, CLI, or MCP.

### 4. Rewire commands and remove the Chat Participant

- Rewire Actions, generic Run Action, SCM Commit Message / Review Changes, and Runs Plan Next Steps in [extension.ts](../src/extension.ts) and [actionsProvider.ts](../src/actionsProvider.ts).
- Preserve selected-run URI handling, SCM population, output preview, and existing Runs follow-ups.
- Replace the former attachment-only follow-up with **Execute in Chat** for generated plans: immediately submit an execution instruction to standard Chat in Agent mode, attach the saved plan as context without duplicating its contents in the message, and preserve normal tool approval boundaries. Keep the old command ID as a compatibility alias.
- Update command labels/descriptions where direct execution replaces opening Chat. Preserve supported legacy command IDs as aliases rather than breaking keybindings unnecessarily.
- Delete `src/chatParticipant.ts`, its imports/registration, pending-run state, static slash-command mapping, and help text.
- Remove `contributes.chatParticipants` from [package.json](../package.json), including every participant slash command and `/transcribe-audio`.

Deliverable: no participant registration, mentions, or participant-generated queries remain in runtime code.

### 5. Remove MCP/CLI code, dependencies, and build surfaces

- Delete `src/mcp/server.ts`, `src/cli.ts`, and `tsconfig.mcp.json`.
- Remove MCP process state, startup, error reporting, environment construction, disposal/deactivation logic, and imports that become unused in [extension.ts](../src/extension.ts). Keep any imports still used by other extension features.
- Remove the `cmsis-dev-cli` package `bin`, `build:mcp`, `smoke:cli`, and `smoke:mcp` entries. Simplify `build:dev` to the clean extension build.
- Replace the old `smoke` command with native-tool/Actions coverage before removing `scripts/smoke-cli.js` and `scripts/smoke-mcp.js`. Reuse [smoke-utils.js](../scripts/smoke-utils.js) for local git fixtures if useful; otherwise delete it once unreferenced.
- Remove the obsolete MCP exclusion from [tsconfig.json](../tsconfig.json).
- Remove `@modelcontextprotocol/sdk` through npm and update [package-lock.json](../package-lock.json). Keep `zod`: [workflowDiagnostics.ts](../src/workflowDiagnostics.ts) uses it independently of MCP. Keep `yaml` and the shared registry/GitHub/git/rendering modules still used by the extension.
- Remove MCP/CLI-only environment variables and dead helper exports after checking remaining callers, including any leftover resolver argument-conversion utilities.
- Update the package description. Review [package-vsix.js](../scripts/package-vsix.js), [.vscodeignore](../.vscodeignore), [launch.json](../.vscode/launch.json), and [release-vsix.yml](../.github/workflows/release-vsix.yml) for removed-script references; change only what is required.
- Build from a clean output directory so deleted entry points cannot survive in generated output or the packaged VSIX. Do not modify archived VSIX files or delete unrelated local artifacts.

Deliverable: no bundled MCP/CLI runtime, entry point, dependency, script, or stale compiled artifact in a new package.

### 6. Update documentation and migration guidance

Update these together with the corresponding runtime changes:

- [README.md](../README.md): feature summary, standard-chat usage, explicit tool-reference examples, Actions/SCM/Runs behavior, transcription, and removal of command-line/MCP instructions.
- [DEVELOPMENT.md](../DEVELOPMENT.md): repository map, build/test commands, native tool schema/registration, extension-host validation, and removal of CLI/MCP development/setup sections.
- [architecture.md](architecture.md): architecture diagrams, execution surfaces, module ownership, model selection, context extension points, build/distribution, and removal of MCP/CLI layers and environment contracts.
- [mvp-presentation.md](mvp-presentation.md): capabilities, diagrams, demos, comparisons, and reuse claims; replace participant/MCP/CLI examples with the native Actions entry point.

Include a short migration note: `@cmsisdev /...`, external MCP connections to the bundled server, and `cmsis-dev-cli` no longer work. In standard tool-enabled Chat, use **CMSIS-Dev Actions** / `#cmsisDevActions`, or use the Actions view and supported commands. Explain the model-selection difference. Do not claim deprecated interfaces remain supported.

Example new usage to verify and document:

- `#cmsisDevActions List available CMSIS-Dev Actions.`
- `#cmsisDevActions Run review-changes for this repository.`
- `#cmsisDevActions Run plan-next-steps using this saved run.`

These are natural-language requests using the tool, not replacement slash commands.

## Validation and acceptance criteria

Use the existing Node test runner and mocked VS Code patterns in [test](../test), with focused new tests rather than introducing a new framework unnecessarily.

### Automated checks

- Tool contribution name/schema and runtime registration agree; no participant contribution or CLI `bin` remains.
- `list` is side-effect-free and includes bundled Actions, workspace overrides, custom workflows, and transcription.
- `run` routes correctly and covers invalid/unknown IDs, required/optional inputs, invalid context, extra instructions, cancellation, errors, and concurrent invocations.
- Required native-tool inputs cannot bypass workflow validation, credential handling, or explicit write confirmations.
- SCM generation still populates the correct repository input; Plan Next Steps uses the selected saved output; metadata enables the same follow-ups.
- Saved outputs, reasoning, retention, run refresh, and cancellation cleanup remain correct. Test output truncation/token-budget handling without losing the full saved result.
- Reuse existing local git prompt smoke assertions to preserve meaningful rendering/context coverage removed with CLI/MCP smoke tests. Mock GitHub and model requests; tests must not require secrets or real external writes.
- Run the focused new tests and existing transcription tests, then `npm run build:dev` and the replacement `npm run smoke`. Use a clean build before tests that import compiled output.
- Validate packaging with `npm run package:vsix`; inspect archive contents for absence of the CLI/MCP entry points and MCP SDK. Retain required runtime dependencies and bundled workflow definitions.

### Extension-host checks

- Standard Chat discovers the native tool, invokes it explicitly, lists Actions, and runs a workflow without participant syntax. Confirm natural-language selection in a supported tool-enabled mode without treating model discretion as a deterministic guarantee.
- Test a bundled workflow, a custom workspace workflow, local changes, a mocked/safe GitHub context, saved-run continuation, and transcription.
- Actions view, Command Palette, SCM buttons, and Runs commands work with the participant removed.
- Reload the extension and confirm tool registration/disposal, language-model provider, Chat Diagnostics, workflow diagnostics, and retained runs still work.
- No CMSIS-Dev MCP process starts; no removed-server warnings appear. Participant and participant slash commands are absent from Chat discovery.
- Search maintained source/configuration/documentation for removed symbols, scripts, environment contracts, and obsolete usage examples. Allow only the intentional migration note/this plan; do not scan or rewrite saved user runs, diagnostics, dependencies, or archived packages.

## Verification record

The following results cover the initial native Actions migration, before the subsequent **Execute in Chat** follow-up change.

| Check | Result |
| --- | --- |
| Clean extension build (`npm run build:dev`) | Passed |
| Full regression suite (`npm run smoke`) | 49 passed, 0 failed |
| Whitespace (`git diff --check`) | Passed; Git reported only line-ending normalization warnings |
| Dependency-complete VSIX | Passed: packaged with the installed `vsce` into a unique temporary directory, without `--no-dependencies`; 909 archive entries, 1,358,554 bytes |
| Packaged contents | Actions runtime, sole shared native tool, provider, bundled workflows (including transcription), YAML, and Zod present; participant contribution, CLI/MCP runtimes, MCP SDK, tests/scripts, embedded archives, and saved user-data directories absent |
| Isolated extension host | Inconclusive: VS Code loaded the development extension and started a local extension host, but the temporary test harness produced no result within 100 seconds |
| Actual standard Chat/UI invocation | Not yet verified manually |

The temporary package and isolated-host files were removed. Existing archived VSIX files and saved user runs/diagnostics were not modified. Direct `vsce` packaging was used because the existing packaging helper's output path would overwrite an archived package.

The automated coverage and archive inspection establish implementation/package readiness, not full release acceptance. Before release, perform the extension-host checks above, particularly explicit `#cmsisDevActions` discovery and execution in standard tool-enabled Chat, retained Actions/SCM/Runs interactions, transcription, provider/diagnostics behavior, and reload/disposal. The isolated-host timeout is not evidence of either successful or failed tool registration.

### Execute in Chat follow-up

The former **Attach to Chat** action is replaced by **Execute in Chat** on generated `plan-next-steps` runs. [runOutputChat.ts](../src/runOutputChat.ts) submits a short instruction to read and execute the attached saved plan in standard Agent Chat with `isPartialQuery: false`, explicit implementation/validation instructions, and normal approval boundaries. The attachment identifies the file and supplies the plan context; neither its path nor its contents are duplicated in the query. The Command Palette uses the active editor, and the old command ID remains a compatibility alias. This does not invoke the removed participant or rerun the planning Action.

Validation: TypeScript compilation and six focused tests passed, covering the execution instruction and file attachment without duplicated plan contents, invalid/empty plans, read/submission errors, Runs menu scope, registration, and migration contracts. Whitespace checks passed. The new follow-up still needs a manual live Chat check; the initial VSIX inspection above predates this change.

## Delivery order and completion gate

Implement in dependency order: behavior tests and contract -> shared Actions service -> working native tool -> command migration and participant removal -> MCP/CLI/build cleanup -> final documentation/package checks. Documentation should evolve with each implementation step, not wait until the end.

Do not remove the old entry points before the replacement can run Actions successfully. Ship the removal and replacement together so users never receive a release with no standard-chat entry point. Completion requires a clean build, passing relevant tests, verified standard-chat invocation, preserved UI/follow-up behavior, and a newly built package containing none of the removed runtimes.
