# CMSIS-Dev MVP Presentation

## Executive Summary

CMSIS-Dev is a VS Code extension for sharing and running reusable AI workflows. Its 11 built-in Actions use the current tool-enabled chat. Results in Runs can feed the next step without copying the chat transcript.

The product starts from a practical problem: teams are already using AI to review pull requests, explain issues, review commits, start implementation work, investigate CI failures, and plan follow-up work, but those workflows often live as private prompts, chat history, or one-off scripts. CMSIS-Dev turns those workflows into versioned assets that can be reused from VS Code views and commands, or discovered and executed through a native tool in standard tool-enabled Chat.

The MVP is intentionally focused on our own GitHub-based development flow: repositories are hosted on GitHub, day-to-day development happens in VS Code, and workflow outputs should be easy to inspect, reuse, and improve. The architecture is broader than the initial workflow set: workflows are data, execution surfaces are adapters, and context providers are isolated from prompt rendering.

## Product Scope

The main scope of CMSIS-Dev is reusable AI workflows.

In the MVP, those workflows support common development tasks:

- Start implementation work from issue context and references.
- Continue from a previous CMSIS-Dev run output into an actionable plan.
- Review staged/local changes before committing or opening a pull request.
- Commit AI-grouped or reviewed local changes with explicit user confirmation.
- Draft a pull request title and body from committed branch changes.
- Rebase the active branch onto the live remote default branch while preserving and restoring local work.
- Review an existing GitHub pull request or selected commits.
- Explain a GitHub issue or a failing GitHub Actions workflow run.
- Transcribe workspace audio or video recordings into speaker-labeled transcripts with executive summaries.
- Create a demo storyboard from a Git revision, then verify and render a narrated WebM.
- Create a custom Action with the wizard or override a workflow in the workspace.

The important product idea is not only the current list of workflows. The important idea is that a team can treat AI workflows as shared engineering assets, with the same expectations we have for scripts, test fixtures, documentation, and CI configuration.

## MVP Goals

CMSIS-Dev is designed around five MVP goals:

1. Share workflows through source control.
2. Run the same workflow from VS Code UI commands and standard tool-enabled Chat through a shared Actions service.
3. Keep workflows easy to override locally for temporary experiments.
4. Preserve a clear path for promoting improvements back to the mainstream repository.
5. Record timing and scope so developers can compare runs. Inspect token usage separately when a provider reports it.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"darkMode": false, "background": "#ffffff", "primaryColor": "#f8fafc", "primaryTextColor": "#111827", "primaryBorderColor": "#475569", "secondaryColor": "#e0f2fe", "secondaryTextColor": "#111827", "secondaryBorderColor": "#0369a1", "tertiaryColor": "#ecfdf5", "tertiaryTextColor": "#111827", "tertiaryBorderColor": "#047857", "mainBkg": "#f8fafc", "secondBkg": "#e0f2fe", "tertiaryBkg": "#ecfdf5", "nodeTextColor": "#111827", "clusterBkg": "#f8fafc", "clusterBorder": "#94a3b8", "lineColor": "#475569", "textColor": "#111827", "edgeLabelBackground": "#ffffff", "actorBkg": "#f8fafc", "actorTextColor": "#111827", "actorBorder": "#475569", "signalTextColor": "#111827", "labelTextColor": "#111827", "loopTextColor": "#111827", "noteBkgColor": "#fef3c7", "noteTextColor": "#111827", "noteBorderColor": "#b45309"}}}%%
mindmap
  root((CMSIS-Dev MVP))
    Reusable AI workflows
      Start work
      Review local changes
      Commit changes
      Create PR
      Auto rebase
      Review PR and commits
      Explain issue and CI failure
      Transcribe audio and video
      Create Demo
    Shared source of truth
      Bundled workflows
      Workspace overrides
      Repository-managed YAML
    Developer experience
      VS Code views
      Native Actions tool
      Direct UI commands
      Saved runs
    Shared execution
      Actions service
      Context validation
      Explicit follow-ups
        Plan next steps
        Execute
    Observability
      Time
      Proxy token usage
      Output metadata
      Reasoning files
```

## Architecture Principles

CMSIS-Dev separates workflow intent from execution mechanics.

- Prompt workflows use YAML. Guarded Actions such as Commit Changes and Create Demo also have native handlers.
- Context providers collect external data from GitHub, local git repositories, previous runs, or user input.
- The renderer turns workflow templates plus resolved context into prompts.
- Thin entry adapters launch the same Actions service from VS Code commands or the native Chat tool.
- The Chat picker selects the model used for Action generation.
- Runs retain the result and Action-specific metadata. Prompt workflows also save a run log. Timing and usage depend on the Action and provider.

This separation keeps the MVP extensible. A new workflow usually means adding or editing YAML. A new context source usually means adding one provider. A new execution surface can reuse the same registry, context resolution, and prompt rendering layers.

## Product Artifact Map

```mermaid
%%{init: {"theme": "base", "themeVariables": {"darkMode": false, "background": "#ffffff", "primaryColor": "#f8fafc", "primaryTextColor": "#111827", "primaryBorderColor": "#475569", "secondaryColor": "#e0f2fe", "secondaryTextColor": "#111827", "secondaryBorderColor": "#0369a1", "tertiaryColor": "#ecfdf5", "tertiaryTextColor": "#111827", "tertiaryBorderColor": "#047857", "mainBkg": "#f8fafc", "secondBkg": "#e0f2fe", "tertiaryBkg": "#ecfdf5", "nodeTextColor": "#111827", "clusterBkg": "#f8fafc", "clusterBorder": "#94a3b8", "lineColor": "#475569", "textColor": "#111827", "edgeLabelBackground": "#ffffff", "actorBkg": "#f8fafc", "actorTextColor": "#111827", "actorBorder": "#475569", "signalTextColor": "#111827", "labelTextColor": "#111827", "loopTextColor": "#111827", "noteBkgColor": "#fef3c7", "noteTextColor": "#111827", "noteBorderColor": "#b45309"}}}%%
flowchart LR
  WorkflowFile[[Workflow YAML]]
  Prompt[Rendered prompt]
  Output[[Saved output]]
  Reasoning[[Reasoning file]]
  Meta[[Metadata JSON]]
  FollowUp[Follow-up action]

  WorkflowFile --> Prompt
  Prompt --> Output
  Prompt -.-> Reasoning
  Output --> Meta
  Reasoning -.-> Meta
  Meta --> FollowUp

  FollowUp --> PRComment[Post PR comment]
  FollowUp --> DraftPR[Submit draft PR]
  FollowUp --> Commit[Commit changes]
  FollowUp --> Continue[Plan next steps]
  FollowUp --> Render[Render demo video]
```

The artifacts are intentionally plain files where possible. That makes runs inspectable, shareable, and useful for future evaluation without requiring a database in the MVP.

## High-Level Architecture

```mermaid
%%{init: {"theme": "base", "themeVariables": {"darkMode": false, "background": "#ffffff", "primaryColor": "#f8fafc", "primaryTextColor": "#111827", "primaryBorderColor": "#475569", "secondaryColor": "#e0f2fe", "secondaryTextColor": "#111827", "secondaryBorderColor": "#0369a1", "tertiaryColor": "#ecfdf5", "tertiaryTextColor": "#111827", "tertiaryBorderColor": "#047857", "mainBkg": "#f8fafc", "secondBkg": "#e0f2fe", "tertiaryBkg": "#ecfdf5", "nodeTextColor": "#111827", "clusterBkg": "#f8fafc", "clusterBorder": "#94a3b8", "lineColor": "#475569", "textColor": "#111827", "edgeLabelBackground": "#ffffff", "actorBkg": "#f8fafc", "actorTextColor": "#111827", "actorBorder": "#475569", "signalTextColor": "#111827", "labelTextColor": "#111827", "loopTextColor": "#111827", "noteBkgColor": "#fef3c7", "noteTextColor": "#111827", "noteBorderColor": "#b45309"}}}%%
flowchart TB
  Catalog([Workflow catalog\nbundled + workspace overrides]):::catalog
  Context([Context sources\nGitHub, local git, prior runs, input]):::context
  Core((Shared\nworkflow core)):::core
  Surfaces([Shared Actions service\ndirect UI commands + native Chat tool]):::surfaces
  Models([Calling chat\nselected harness and model]):::models
  Outputs([Saved runs\noutput and metadata]):::outputs

  Catalog -->|load| Core
  Context -->|resolve| Core
  Core ==>|render prompt| Surfaces
  Surfaces <-->|prompt and continuation| Models
  Surfaces -->|persist| Outputs

  classDef catalog fill:#dbeafe,stroke:#2563eb,color:#111827,stroke-width:2px
  classDef context fill:#dcfce7,stroke:#16a34a,color:#111827,stroke-width:2px
  classDef core fill:#fef3c7,stroke:#d97706,color:#111827,stroke-width:3px
  classDef surfaces fill:#fae8ff,stroke:#a21caf,color:#111827,stroke-width:2px
  classDef models fill:#e0f2fe,stroke:#0284c7,color:#111827,stroke-width:2px
  classDef outputs fill:#fee2e2,stroke:#dc2626,color:#111827,stroke-width:2px
  linkStyle 0 stroke:#2563eb,stroke-width:2px
  linkStyle 1 stroke:#16a34a,stroke-width:2px
  linkStyle 2 stroke:#d97706,stroke-width:3px
  linkStyle 3 stroke:#0284c7,stroke-width:2px
  linkStyle 4 stroke:#dc2626,stroke-width:2px
```

## Workflow Distribution Model

CMSIS-Dev supports a practical workflow lifecycle:

1. A golden workflow is distributed with the extension or shared through the mainstream repository.
2. A developer can create a workspace override under `.cmsis-dev/workflows/` for an overridable workflow.
3. The override replaces the workflow with the same `id` for that workspace only.
4. The developer can test and improve the workflow during normal development.
5. Useful improvements can be committed back to the mainstream repository.
6. The next distributed version makes the improved workflow available to everyone.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"darkMode": false, "background": "#ffffff", "primaryColor": "#f8fafc", "primaryTextColor": "#111827", "primaryBorderColor": "#475569", "secondaryColor": "#e0f2fe", "secondaryTextColor": "#111827", "secondaryBorderColor": "#0369a1", "tertiaryColor": "#ecfdf5", "tertiaryTextColor": "#111827", "tertiaryBorderColor": "#047857", "mainBkg": "#f8fafc", "secondBkg": "#e0f2fe", "tertiaryBkg": "#ecfdf5", "nodeTextColor": "#111827", "clusterBkg": "#f8fafc", "clusterBorder": "#94a3b8", "lineColor": "#475569", "textColor": "#111827", "edgeLabelBackground": "#ffffff", "actorBkg": "#f8fafc", "actorTextColor": "#111827", "actorBorder": "#475569", "signalTextColor": "#111827", "labelTextColor": "#111827", "loopTextColor": "#111827", "noteBkgColor": "#fef3c7", "noteTextColor": "#111827", "noteBorderColor": "#b45309"}}}%%
flowchart LR
  Golden[Golden workflow\nmainstream repo] --> Extension[Distributed extension\nor repo-managed workflow files]
  Extension --> Developer[Developer workspace]
  Developer --> Override[Local override\n.cmsis-dev/workflows]
  Override --> Test[Test in VS Code\nChat, Actions, Runs]
  Test --> Promote{Useful improvement?}
  Promote -->|yes| PullRequest[PR to mainstream repo]
  PullRequest --> Golden
  Promote -->|no| LocalOnly[Keep local\nor discard]
```

This model makes local experimentation cheap without fragmenting the team. Temporary changes stay local. Valuable changes become reviewed, versioned assets.

## Key Architecture Elements

### Workflow Definitions

Workflow definitions are the product's core asset.

They describe:

- Workflow identity, title, and description.
- Inputs required by the workflow.
- Context providers needed to resolve those inputs.
- Prompt template used to produce the final AI request.
- Follow-up actions supported by the generated output.

Because workflows are data, they can be shared, reviewed, versioned, diffed, and tested like any other engineering artifact.

### Shared Workflow Core

The shared core owns the logic that must remain consistent across all execution surfaces:

- Load installed workflows and workspace overrides.
- Merge workflows by `id`.
- Resolve supported context inputs.
- Project context into template placeholders.
- Render prompts from workflow templates.
- Normalize metadata and follow-up state.

This is the architectural center of the MVP. The shared Actions service adds model/audio execution and persistence so UI commands and native Chat invocation do not become separate implementations of workflow behavior.

### VS Code Extension

The VS Code extension is the main developer experience.

It provides:

- An Actions view grouped into Development, Investigation, Operations, Collaboration and Utilities. The **+** wizard adds workflows under Custom Actions.
- A Workflows view for inspecting effective workflow files.
- A Runs view for browsing saved outputs.
- Commands for review, commit/PR workflows, issue-to-work handoff, token management, and workflow refresh.
- Integration with VS Code SecretStorage for tokens.
- Native Actions discovery/execution in the existing VS Code Chat conversation.
- Actions use the selected model and earlier results in the calling conversation. Codex can use native tools when available. The local MCP bridge is optional for clients that need it.
- A CMSIS-Dev language-model provider and Chat Diagnostics for proxy requests.
- Follow-ups to plan next steps from findings, execute a saved plan in Chat, open reasoning, post a review, submit a draft PR, or commit reviewed changes.

The extension is deliberately an adapter over the workflow core. It owns UI, interaction, and persistence, but workflow behavior comes from the shared workflow definitions and core modules.

### Native Actions Tool and Direct Commands

**CMSIS-Dev Actions** (`#cmsisDevActions`, public tool name `cmsisDevActions`) makes the effective workflow catalog available in standard Chat with tool invocation enabled, including Agent mode.

Example requests for a demo:

- `#cmsisDevActions List available CMSIS-Dev Actions.`
- `#cmsisDevActions Run review-changes for this repository.`
- `#cmsisDevActions Run plan-next-steps using this saved run.`

These are natural-language requests, not slash commands; model-driven selection is not guaranteed in every chat mode. `operation: "list"` discovers Actions without executing them. `operation: "run"` requires `actionId` and executes through the shared service. Optional `inputs` are keyed by workflow input ID and contain strings or supported typed context objects. `additionalInstructions` is separate from resolved context, while `runOutputUri` identifies an existing saved result for continuation. Credentials stay in existing integration storage, not tool inputs.

UI commands send regular turns to the current chat. Choose **Plan Next Steps** on an eligible saved output, then **Execute** on the plan. VS Code 1.131 and newer keep your draft and attachments.

Both entry paths use the same service. The chat reports completion, cancellation, failure or a need for attention and links to a saved run when available. Publishing, pushing, and committing are not automatic consequences of generation.

The YAML-backed `transcribe-audio` Action appears alongside other Actions in the grouped Tree and **Run AI Action** picker. Use `#cmsisDevActions Run transcribe-audio` in standard Chat or the retained **Transcribe Audio** Command Palette command. Its native handler opens the recording picker (`inputs: []`), while its YAML `promptTemplate` controls the executive-summary body. Confirmation, optional media-tool installation, cancellation, and temporary-media cleanup are preserved. There is no separate transcription Chat tool.

### Language Model Provider

For text Actions, the calling conversation supplies the model and authentication. With [Codex](../README.md#connect-codex), choose the harness and its model before the first prompt. Start a new chat when changing providers. The optional CMSIS-Dev proxy is a separate provider. The Arm proxy requires Arm network access, sometimes via VPN, and a provider key. Transcribe Audio also needs the key for the audio upload.

The provider discovers models from the configured API endpoint and exposes them in VS Code's picker. Action prompts return to the current agent, so each turn uses the model selected in that chat.

The design keeps model transport separate from workflow definitions. A workflow does not need to know whether the model is provided by VS Code, a hosted OpenAI-compatible service, or another future provider.

## Separation of Concerns

```mermaid
%%{init: {"theme": "base", "themeVariables": {"darkMode": false, "background": "#ffffff", "primaryColor": "#f8fafc", "primaryTextColor": "#111827", "primaryBorderColor": "#475569", "secondaryColor": "#e0f2fe", "secondaryTextColor": "#111827", "secondaryBorderColor": "#0369a1", "tertiaryColor": "#ecfdf5", "tertiaryTextColor": "#111827", "tertiaryBorderColor": "#047857", "mainBkg": "#f8fafc", "secondBkg": "#e0f2fe", "tertiaryBkg": "#ecfdf5", "nodeTextColor": "#111827", "clusterBkg": "#f8fafc", "clusterBorder": "#94a3b8", "lineColor": "#475569", "textColor": "#111827", "edgeLabelBackground": "#ffffff", "actorBkg": "#f8fafc", "actorTextColor": "#111827", "actorBorder": "#475569", "signalTextColor": "#111827", "labelTextColor": "#111827", "loopTextColor": "#111827", "noteBkgColor": "#fef3c7", "noteTextColor": "#111827", "noteBorderColor": "#b45309"}}}%%
flowchart LR
  Workflow([Workflow YAML\nwhat to do]):::workflow
  Context([Context providers\nwhat data to collect]):::context
  Core((Workflow core\nhow to render)):::core
  Surface([Surface adapters\nwhere it runs]):::surface
  Model([Calling chat\nwho generates]):::model
  Persistence([Run persistence\nwhat happened]):::persistence

  Workflow --> Core
  Context --> Core
  Core ==>|rendered prompt| Surface
  Surface --> Model
  Surface --> Persistence

  W1([review-changes.yml]):::example
  C1([GitHub PR context]):::example
  C2([local git diff]):::example
  S1([VS Code view]):::example
  S2([Native Actions tool]):::example
  S3([SCM / Runs commands]):::example

  W1 -.-> Workflow
  C1 -.-> Context
  C2 -.-> Context
  S1 -.-> Surface
  S2 -.-> Surface
  S3 -.-> Surface

  classDef workflow fill:#dbeafe,stroke:#2563eb,color:#111827,stroke-width:2px
  classDef context fill:#dcfce7,stroke:#16a34a,color:#111827,stroke-width:2px
  classDef core fill:#fef3c7,stroke:#d97706,color:#111827,stroke-width:3px
  classDef surface fill:#fae8ff,stroke:#a21caf,color:#111827,stroke-width:2px
  classDef model fill:#e0f2fe,stroke:#0284c7,color:#111827,stroke-width:2px
  classDef persistence fill:#fee2e2,stroke:#dc2626,color:#111827,stroke-width:2px
  classDef example fill:#f8fafc,stroke:#64748b,color:#111827,stroke-width:1px,stroke-dasharray:4 3
  linkStyle 0 stroke:#2563eb,stroke-width:2px
  linkStyle 1 stroke:#16a34a,stroke-width:2px
  linkStyle 2 stroke:#d97706,stroke-width:3px
  linkStyle 3 stroke:#0284c7,stroke-width:2px
  linkStyle 4 stroke:#dc2626,stroke-width:2px
```

This structure gives the MVP a clean growth path:

- Add a workflow without changing UI code.
- Add a context provider without changing the renderer.
- Add another execution surface without duplicating workflow logic.
- Add another model provider without rewriting workflow definitions.

## Why This Approach

CMSIS-Dev chooses a workflow-centric architecture instead of a chat-history-centric architecture.

That matters because teams need repeatability. A useful workflow should not depend on remembering which prompt someone typed last week. It should be a versioned artifact with explicit inputs, known context sources, and measurable outputs.

### Advantages

- Reuse: the same workflow runs through direct VS Code commands and native tool-enabled Chat.
- Governance: golden workflows can be reviewed and committed to the mainstream repository.
- Experimentation: local overrides allow temporary improvements without breaking shared behavior.
- Consistency: context gathering and prompt rendering are shared across surfaces.
- Developer fit: VS Code integration keeps workflows close to code, git, debugging, testing, and review.
- Predictable execution: direct commands and Chat share context validation, persistence, cancellation, and explicit follow-up boundaries.
- Observability: run metadata creates a foundation for measuring cost, latency, and quality.

## Comparison With Alternatives

| Alternative | Description | Strengths | Limitations compared with CMSIS-Dev |
| --- | --- | --- | --- |
| Plain prompt documents | Store prompts in markdown or wiki pages and copy them into Chat. | Simple, low tooling cost. | Manual context gathering, weak repeatability, no integrated saved-run metadata. |
| Ad hoc scripts | Write scripts for each task, such as PR review or issue explanation. | Can be automated and customized deeply. | Workflow logic fragments across scripts; hard to expose naturally in VS Code Chat; less discoverable for developers. |
| CI-only AI jobs | Run AI workflows only in GitHub Actions or another CI system. | Good repeatability and centralized control. | Slow feedback loop; not integrated with local development; harder to iterate on workflows. |
| VS Code commands only | Build each AI action as custom extension code. | Strong editor integration. | Each workflow requires code changes; harder to distribute as team-editable assets or discover from Chat. |
| MCP-only tools | Expose AI workflows only as MCP tools. | Good agent interoperability. | Does not provide a first-class VS Code developer experience by itself; less visible to developers. |
| CMSIS-Dev workflow architecture | Declarative workflows with direct VS Code commands and a native Chat Actions tool. | Shared source of truth, local overrides, editor integration, discoverable Actions, measurable saved runs. | Requires VS Code and a tool-enabled chat mode for Chat invocation; external headless execution is not provided. |

The alternatives are valid in specific contexts. CMSIS-Dev combines their strongest properties: editor-native development, source-controlled workflow assets, native Chat discovery, and persistent results. A local MCP client can use the tool while the owning VS Code window is open. Standalone headless CI execution is not provided.

## Initial MVP Use Cases

### Review Local Changes

Review Changes prepares a staged selection and compares its captured index with `HEAD`. **Commit Changes** on that review commits the verified snapshot. Standalone **Commit Changes** instead selects whole files.

### Review Pull Request

The workflow fetches PR metadata and changed files from GitHub, renders a review prompt, saves the output, and can support follow-up actions such as posting a review comment.

### Create Pull Request

Create PR compares committed branch changes with the default branch. It uses repository templates and a matching staged review when available. Uncommitted changes stay out. **Submit PR** asks for confirmation before publishing a draft.

### Explain Issue

The workflow fetches issue metadata, comments, and linked references to help a developer understand the problem, likely affected areas, and possible next steps.

### Explain CI Failure

The workflow collects GitHub Actions run context, failing jobs, and log excerpts to produce a focused diagnosis.

### Create Demo

Create Demo pins the Git revision and saves an editable storyboard. **Render Demo Video** verifies the scenes in an offline VS Code instance before recording them in a fresh editor. **Open Demo Video** plays the result. This is a two-step workflow: producing a storyboard alone does not produce a video.

## Metrics and Observability

Prompt-based runs record elapsed time, generation time, character counts and workflow identity. The calling chat is identified as **Active Chat**; the Actions tool does not supply the underlying model ID or token counts. Other receipts differ: a commit records its hash and files, and transcription records media duration and reported audio usage.

The VS Code Chat Diagnostics view separately reports recent proxy request usage by chat session, including internal requests. Its token totals cover retained requests only: cached tokens are included in input, reasoning tokens are included in output, and missing provider usage is not treated as zero. Token totals can help investigate usage but are not a monetary cost calculation without model-specific rates.

Possible evaluation metrics, not a list of built-in reports:

| Metric | Why it matters |
| --- | --- |
| Runs per workflow | Shows which workflows are actually useful. |
| Median and p95 elapsed time | Shows developer experience and latency impact. |
| Median and p95 generation time | Separates model latency from input collection and file work. |
| Tokens per workflow | Requires attributable provider usage; do not infer cost from character counts. |
| Output size | Helps detect overly verbose or empty outputs. |
| Cancellation rate | Indicates confusing input flows or slow workflows. |
| Follow-up usage rate | Shows whether outputs lead to useful actions such as PR creation or comments. |
| Override frequency | Shows where teams are actively improving workflows. |
| Promotion rate | Measures how often local improvements become golden workflows. |
| Re-run rate after workflow changes | Helps evaluate whether prompt improvements change behavior. |

Future metrics can combine metadata with developer feedback:

- Thumbs up or thumbs down per run.
- Manual rating of usefulness.
- Whether a generated PR body was edited before submission.
- Whether an AI review comment was posted, discarded, or rewritten.
- Whether CI explanations reduced time to fix.
- Whether review workflows catch issues before human review.

## Improvement Ideas

### Workflow Sharing and Governance

- Add first-class loading from a shared GitHub workflow repository.
- Define workflow channels such as stable, experimental, and local.
- Add signed or pinned workflow versions for reproducibility.
- Add PR checks that validate workflow YAML, render sample prompts, and detect missing placeholders.
- Add workflow changelogs and ownership metadata.

### Workflow Authoring

- Extend the existing Create Action Workflow wizard with template previews.
- Add sample input fixtures for each workflow.
- Add tests that compare rendered prompts against expected snapshots.
- Add schema-driven completion and hover help for workflow YAML.

### Future CI and Automation

These ideas require a separately designed execution interface; the current MVP runs Actions inside VS Code.

- Explore a dedicated headless execution interface for GitHub Actions.
- Define explicit credentials, output persistence, and publishing approvals for any future CI integration.
- Add baseline comparisons for workflow output across model versions.
- Add batch execution for evaluating multiple workflows against test fixtures.

### Model and Provider Support

- Support multiple OpenAI-compatible endpoints.
- Store model capability metadata such as context window, output limit, and tool support.
- Add policy controls for which workflows can use which models.
- Add cost estimates before running large prompts.

### Output Quality and Feedback

- Add explicit feedback buttons on saved runs.
- Track edited versus accepted generated text.
- Connect workflow improvements to before-and-after metrics.
- Add quality dashboards for workflow maintainers.

### Security and Trust

- Explain which credential source is active without displaying secret values.
- Add trust prompts for workspace-provided workflow overrides.
- Add allowlists for context providers that can access local files or repository data.
- Redact sensitive values from saved reasoning and metadata where needed.

## MVP Message

CMSIS-Dev is not only a VS Code extension with a few AI commands. It is an architecture for turning repeated AI-assisted development practices into shared, versioned, measurable workflows.

The MVP proves the core idea in a realistic environment: GitHub repositories, VS Code development, local git changes, pull requests, issues, CI failures, CMSIS-Dev model selection, native Chat Actions, and saved outputs with explicit follow-ups.

The next step is to grow the workflow catalog and distribution model while preserving the separation of concerns that makes the current MVP extensible.