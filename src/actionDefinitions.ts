import type { WorkflowDefinition } from "./types";

export const CREATE_DEMO_ACTION_ID = "create-demo";
export const CREATE_DEMO_ICON = "device-camera-video";
export const createDemoActionDefinition = {
  id: CREATE_DEMO_ACTION_ID,
  title: "Create Demo",
  description: "Storyboard a pull request or Git revision in the VS Code workbench or with a selected VSIX.",
  type: CREATE_DEMO_ACTION_ID,
  inputs: [
    { id: "pullRequest", label: "GitHub PR number, owner/repo#number, or URL (instead of commit or refs)", type: "text", required: false },
    { id: "vsix", label: "Local VSIX path, direct HTTPS download URL, or GitHub Actions artifact URL", type: "text", required: false },
    { id: "briefFile", label: "Demo brief file path", type: "text", required: false },
    { id: "commit", label: "Git commit (optional explicit revision)", type: "text", required: false },
    { id: "base", label: "Comparison base ref (with head)", type: "text", required: false },
    { id: "head", label: "Comparison head ref (with base)", type: "text", required: false },
    { id: "githubRepository", label: "GitHub repository as owner/repo or URL (optional)", type: "text", required: false },
    { id: "rootPath", label: "Workspace repository path (optional)", type: "text", required: false },
    { id: "contextFiles", label: "UTF-8 text file paths in the selected repository (one per line)", type: "text", required: false },
    { id: "urls", label: "HTTPS reference URLs (space or newline separated)", type: "text", required: false }
  ],
  followUps: ["openDemoStoryboard", "renderDemoVideo"]
} satisfies WorkflowDefinition;

export const TRANSCRIBE_ACTION_ID = "transcribe-audio";
export const transcribeAudioActionDefinition: WorkflowDefinition = {
  id: TRANSCRIBE_ACTION_ID,
  title: "Transcribe Audio",
  description: "Transcribe a recording by speaker and summarize the discussion.",
  type: TRANSCRIBE_ACTION_ID,
  inputs: []
};

export const AUTO_REBASE_ACTION_ID = "auto-rebase";
export const autoRebaseActionDefinition: WorkflowDefinition = {
  id: AUTO_REBASE_ACTION_ID,
  title: "Auto Rebase",
  description: "Rebase onto the remote's current default branch, restore local edits, and get help with conflicts.",
  type: AUTO_REBASE_ACTION_ID,
  inputs: [
    { id: "rootPath", label: "Workspace repository path (optional)", type: "text" },
    { id: "remote", label: "Configured Git remote (optional)", type: "text" }
  ]
};

export const START_WORK_ACTION_ID = "start-work";
export const startWorkActionDefinition: WorkflowDefinition = {
  id: START_WORK_ACTION_ID,
  title: "Start Work",
  description: "Create a local branch for selected issues and explain the work.",
  type: START_WORK_ACTION_ID,
  inputs: [
    { id: "issues", label: "Issue numbers or URLs (optional; otherwise choose interactively)", type: "text" },
    { id: "rootPath", label: "Workspace repository path (optional)", type: "text" }
  ]
};

export const interactiveActions = new Map<string, WorkflowDefinition>(
  [startWorkActionDefinition, autoRebaseActionDefinition, transcribeAudioActionDefinition, createDemoActionDefinition]
    .map((workflow) => [workflow.id, workflow])
);

export function matchesInteractiveActionContract(configured: WorkflowDefinition, builtin: WorkflowDefinition): boolean {
  return configured.type === builtin.type
    && Array.isArray(configured.inputs)
    && configured.inputs.every((input) => builtin.inputs.some((expected) =>
      input?.id === expected.id && (input.type ?? "text") === expected.type))
    && builtin.inputs.every((expected) => {
      const count = configured.inputs.filter((input) => input.id === expected.id).length;
      return count === 1 || (count === 0 && expected.required === false);
    });
}

export function interactiveActionCatalog(workflows: WorkflowDefinition[]): Map<string, WorkflowDefinition> {
  const definitions = new Map(workflows.map((workflow) => [workflow.id, workflow]));
  for (const builtin of interactiveActions.values()) {
    if (!definitions.has(builtin.id)) definitions.set(builtin.id, builtin);
  }
  return definitions;
}

export function completeInteractiveAction(configured: WorkflowDefinition): WorkflowDefinition {
  const builtin = interactiveActions.get(configured.id);
  if (!builtin || builtin === configured) return configured;
  if (!matchesInteractiveActionContract(configured, builtin)) {
    throw new Error(`Workflow ID '${builtin.id}' is reserved for its guarded interactive Action; keep its type and input contract.`);
  }
  const missing = builtin.inputs.filter((input) => !configured.inputs.some(({ id }) => id === input.id));
  return missing.length ? { ...configured, inputs: [...configured.inputs, ...missing] } : configured;
}
