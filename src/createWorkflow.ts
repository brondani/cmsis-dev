import * as vscode from "vscode";
import type { WorkflowDefinition, WorkflowFollowUp, WorkflowInputDefinition } from "./types";
import { isNewWorkflowId, listUnavailableWorkflowIds, resolveNewWorkflowConfigUri, saveNewWorkspaceWorkflow } from "./workflowConfig";

const TITLE = "Create Action Workflow";
type InputType = NonNullable<WorkflowInputDefinition["type"]>;

const inputOptions: Record<InputType, { id: string; label: string; description: string; fields: string[] }> = {
  text: { id: "instructions", label: "Text", description: "Ask for a topic, instructions, or a short description", fields: [] },
  "github-pr-context": { id: "pr", label: "GitHub pull request", description: "PR details and changed-file patches", fields: ["prUrl", "prTitle", "prBody", "fileSections"] },
  "github-issue-context": { id: "issue", label: "GitHub issue", description: "Issue details, comments, and links", fields: ["url", "title", "body", "comments", "linkedPrs", "relatedIssues"] },
  "git-local-changes-context": { id: "changes", label: "Local Git changes", description: "Branch and working-tree diff against the repository base", fields: ["repoPath", "currentBranch", "fileSections"] },
  "git-commit-context": { id: "commits", label: "Git commits", description: "Selected commit summaries and patches", fields: ["repoPath", "selectedCommits", "fileSections"] },
  "run-output-context": { id: "sourceRun", label: "Saved CMSIS-Dev run", description: "Previous Action output and its recorded repository", fields: ["workflowTitle", "repositoryRoot", "output"] },
  "github-workflow-run-context": { id: "workflowRun", label: "GitHub Actions run", description: "Workflow run details, jobs, and log excerpts", fields: ["url", "title", "sha", "failingJobsSummary", "logs"] }
};

const followUpOptions: Array<{ id: WorkflowFollowUp; label: string; description: string; requires?: InputType }> = [
  { id: "openReasoning", label: "Open Reasoning", description: "Open the saved prompt and run details" },
  { id: "fixInChat", label: "Fix in Chat", description: "Pass the saved findings to VS Code Chat for verification and fixes" },
  { id: "openPr", label: "Open PR", description: "Open the source pull request", requires: "github-pr-context" },
  { id: "postComment", label: "Post Comment", description: "Review and confirm posting the output as GitHub PR feedback", requires: "github-pr-context" },
  { id: "openIssue", label: "Open Issue", description: "Open the source GitHub issue", requires: "github-issue-context" },
  { id: "openWorkflowRun", label: "Open Workflow Run", description: "Open the source GitHub Actions run", requires: "github-workflow-run-context" }
];

let creatingWorkflow = false;

export async function createActionWorkflow(): Promise<{ uri: vscode.Uri; title: string } | undefined> {
  if (creatingWorkflow) return undefined;
  creatingWorkflow = true;
  try {
    const config = await resolveNewWorkflowConfigUri();
    if (config?.scheme !== "file") {
      void vscode.window.showWarningMessage("Open a local workspace folder before creating an Action workflow.");
      return undefined;
    }
    const title = await askText("Name", "Name shown in the Actions view", "Summarize CI Failures");
    if (!title) return undefined;
    const unavailable = await listUnavailableWorkflowIds();
    const suggestedId = title.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 80).replace(/^-|-$/g, "");
    const id = await askText("Action ID", "Permanent ID used by Chat and workspace workflows", "summarize-ci-failures", suggestedId, (value) => {
      if (!isNewWorkflowId(value)) return "Use up to 80 lowercase letters, digits and single hyphens. Choose a non-reserved filename.";
      return unavailable.has(value) ? "This Action ID is already in use." : undefined;
    });
    if (!id) return undefined;
    const description = await askText("Description", "When should someone use this Action?", "Summarize failed jobs and identify next steps.");
    if (!description) return undefined;

    const choices = Object.entries(inputOptions).map(([type, option]) => ({ ...option, type: type as InputType }));
    let pickedInputs: typeof choices;
    let placeHolder = "Select the evidence or text the Action should ask for at run time";
    do {
      const selected = await vscode.window.showQuickPick(choices, {
        title: `${TITLE} · Inputs`, placeHolder, canPickMany: true, ignoreFocusOut: true
      });
      if (!selected) return undefined;
      pickedInputs = selected;
      placeHolder = "Select at least one input, or press Escape to cancel";
    } while (!pickedInputs.length);
    const types = new Set(pickedInputs.map(({ type }) => type));
    const textLabel = types.has("text") ? await askText("Text input", "What should the person running the Action enter?", "Topic or instructions", "Instructions") : undefined;
    if (types.has("text") && !textLabel) return undefined;
    const inputs: WorkflowInputDefinition[] = pickedInputs.map(({ id, label, type }) => ({ id, label: type === "text" ? textLabel! : label, type, required: true }));

    const task = await askText("Task and output", "What should the model do, and what should the result contain?", "Identify the first actionable failure, cite the log evidence, and list concrete next steps.");
    if (!task) return undefined;
    const pickedFollowUps = await vscode.window.showQuickPick(
      followUpOptions.filter(({ requires }) => !requires || types.has(requires))
        .map((option) => ({ ...option, picked: option.id === "openReasoning" })),
      { title: `${TITLE} · Follow-ups`, placeHolder: "Select actions to offer on a saved result", canPickMany: true, ignoreFocusOut: true }
    );
    if (!pickedFollowUps) return undefined;
    const followUps = pickedFollowUps.length ? pickedFollowUps : [followUpOptions[0]];
    const evidence = pickedInputs.map(({ id, fields }, index) => {
      const values = fields.length ? fields.map((field) => `${field}:\n{{${id}_${field}}}`) : [`{{${id}}}`];
      return [`### ${inputs[index].label}`, values.join("\n\n")].join("\n");
    });
    const workflow: WorkflowDefinition = {
      id, title, description, type: "prompt", inputs, followUps: followUps.map(({ id }) => id),
      promptTemplate: [task, "Use the following run inputs as evidence. Point out missing evidence and avoid claims you cannot support.", ...evidence].join("\n\n") + "\n"
    };

    const save = "Save Action";
    const choice = await vscode.window.showInformationMessage(`Create “${title}”?`, {
      modal: true,
      detail: [description, `Action ID: ${id}`, `Inputs: ${inputs.map(({ label }) => label).join(", ")}`, `Follow-ups: ${followUps.map(({ label }) => label).join(", ")}`, `Task: ${task}`, `Workflow location: ${config.fsPath}`].join("\n\n")
    }, save);
    if (choice !== save) return undefined;
    return { uri: await saveNewWorkspaceWorkflow(config, workflow), title };
  } finally {
    creatingWorkflow = false;
  }
}

async function askText(step: string, prompt: string, placeHolder: string, value?: string, validate?: (value: string) => string | undefined): Promise<string | undefined> {
  const answer = await vscode.window.showInputBox({
    title: `${TITLE} · ${step}`, prompt, placeHolder, value, ignoreFocusOut: true,
    validateInput: (text) => !text.trim() ? "Enter a value to continue." : validate?.(text.trim())
  });
  return answer?.trim();
}
