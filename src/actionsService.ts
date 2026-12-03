import * as vscode from "vscode";
import { loadWorkflowDefinitions } from "./workflowConfig";
import { WorkflowDefinition, WorkflowFollowUp } from "./types";
import { workflowSchema } from "./workflowSchema";
import { COMMIT_ACTION_ID, commitActionDefinition } from "./commitActionDefinition";
import { runAudioTranscription } from "./workflows/audioTranscription";
import { runPromptWorkflow } from "./workflows/promptWorkflow";
import { AUTO_REBASE_ACTION_ID, CREATE_DEMO_ACTION_ID, START_WORK_ACTION_ID, TRANSCRIBE_ACTION_ID, interactiveActions, completeInteractiveAction, interactiveActionCatalog } from "./actionDefinitions";
import type { RequestActionText } from "./actionConversation";
import type { ReviewedSelection } from "./reviewChanges";

export interface ActionRunOptions {
  requestText?: RequestActionText;
  inputs?: Record<string, string | Record<string, string | number>>;
  additionalInstructions?: string;
  presetRunOutputUri?: vscode.Uri;
  repositoryRootPath?: string;
  reviewedSelection?: ReviewedSelection;
  onStatus?: (status: string) => void;
  cancellationToken?: vscode.CancellationToken;
  interactive?: boolean;
  skipIssueExplanation?: boolean;
}

export interface ActionResult {
  status: "completed" | "cancelled" | "failed" | "needs-attention";
  actionId: string;
  rebaseRecoveryRoot?: string;
  output?: string;
  outputUri?: string;
  storyboardUri?: string;
  model?: string;
  followUps?: WorkflowFollowUp[];
  message?: string;
}

export async function listActions(): Promise<Array<Pick<WorkflowDefinition, "id" | "title" | "description" | "inputs">>> {
  const catalog = await loadActionCatalog();
  return [...catalog.values()].map(validateAction).filter((workflow) => workflow.id !== "plan-next-steps")
    .map(({ id, title, description, inputs }) => ({ id, title, description, inputs }));
}

async function loadActionCatalog(): Promise<Map<string, WorkflowDefinition>> {
  const catalog = interactiveActionCatalog(await loadWorkflowDefinitions());
  if (!catalog.has(COMMIT_ACTION_ID)) catalog.set(COMMIT_ACTION_ID, commitActionDefinition);
  return catalog;
}

function validateAction(definition: WorkflowDefinition): WorkflowDefinition {
  if (definition === commitActionDefinition) return definition;
  const workflow = workflowSchema.parse(completeInteractiveAction(definition));
  if (!interactiveActions.has(workflow.id) && !workflow.promptTemplate?.trim()) {
    throw new Error(`Missing promptTemplate in workflow '${workflow.id}'.`);
  }
  return workflow;
}

export async function runAction(actionId: string, storagePath: string, options: ActionRunOptions = {}): Promise<ActionResult> {
  try {
    if (options.cancellationToken?.isCancellationRequested) {
      return { status: "cancelled", actionId };
    }
    const actions = await loadActionCatalog();
    const configured = actions.get(actionId);
    if (!configured) {
      throw new Error(`Unknown CMSIS-Dev Action '${actionId}'. Available Actions: ${[...actions.keys()].filter((id) => id !== "plan-next-steps").join(", ")}.`);
    }
    const workflow = validateAction(configured);
    const acceptsRunOutput = workflow.inputs.some((input) => input.type === "run-output-context");
    if (actionId === "plan-next-steps" && (!options.presetRunOutputUri || !acceptsRunOutput)) {
      throw new Error("Plan Next Steps requires an eligible saved run (runOutputUri) and a run-output-context input.");
    }
    if (actionId === COMMIT_ACTION_ID) {
      const { runCommitChanges } = await import("./workflows/commitChanges");
      return await runCommitChanges(storagePath, options);
    }
    if (actionId === CREATE_DEMO_ACTION_ID) {
      const { runCreateDemo } = await import("./workflows/createDemo");
      return await runCreateDemo(workflow, storagePath, options);
    }
    if (actionId === AUTO_REBASE_ACTION_ID) {
      const { runAutoRebaseAction } = await import("./workflows/autoRebase");
      return await runAutoRebaseAction(storagePath, options);
    }
    if (actionId === START_WORK_ACTION_ID) {
      const { runStartWork } = await import("./workflows/startWork");
      const started = await runStartWork(storagePath, options);
      if (started.status !== "completed" || !started.explainIssueInputs || options.skipIssueExplanation) return started;
      let explanation: ActionResult;
      try {
        const definition = actions.get("explain-issue");
        if (!definition) throw new Error("Explain Issue workflow is unavailable");
        const explanationWorkflow: WorkflowDefinition = {
          ...validateAction(definition),
          id: actionId,
          type: "explain-issue",
          title: workflow.title
        };
        const issueInputId = explanationWorkflow.inputs.find((input) => input.type === "github-issue-context")?.id ?? "issue";
        const explainInputs = issueInputId === "issue" || !("issue" in started.explainIssueInputs)
          ? started.explainIssueInputs
          : { [issueInputId]: started.explainIssueInputs.issue };
        const execution = await runPromptWorkflow(explanationWorkflow, {
          ...options,
          inputs: explainInputs,
          ...(started.repositoryRootPath
            ? {
                preferredRepository: {
                  rootPath: started.repositoryRootPath,
                  workspaceFolderName: started.workspaceFolderName ?? started.repositoryRootPath
                }
              }
            : {}),
          additionalInstructions: ["Begin by identifying the new branch and selected issues. Explain their combined engineering goal and acceptance criteria.", started.workInstructions, options.additionalInstructions].filter(Boolean).join("\n\n")
        });
        explanation = execution ? {
          status: "completed", actionId, output: execution.output, outputUri: execution.outputFile.toString(),
          model: execution.metadata.modelName, followUps: execution.metadata.followUps
        } : { status: "cancelled", actionId };
      } catch (error) {
        explanation = { status: options.cancellationToken?.isCancellationRequested ? "cancelled" : "failed", actionId, message: error instanceof Error ? error.message : String(error) };
      }
      return {
        ...explanation, status: "completed",
        message: [started.message, explanation.status !== "completed" ? `Branch creation succeeded; Explain Issue ${explanation.status}: ${explanation.message ?? "run Explain Issue again when ready"}.` : undefined].filter(Boolean).join("\n")
      };
    }
    if (actionId === TRANSCRIBE_ACTION_ID) {
      if (Object.keys(options.inputs ?? {}).length || options.additionalInstructions || options.presetRunOutputUri || options.reviewedSelection) {
        throw new Error("Transcribe Audio uses an interactive workspace recording picker and does not accept workflow inputs or instructions.");
      }
      const transcription = await runAudioTranscription(storagePath, options.cancellationToken, {
        workflowTitle: workflow.title, requestText: options.requestText
      });
      return transcription
        ? {
            status: "completed", actionId, outputUri: transcription.outputFile.toString(),
            output: transcription.summary, message: "Transcription and executive summary saved."
          }
        : { status: "cancelled", actionId, message: "No audio transcription was saved." };
    }
    if (options.presetRunOutputUri && !acceptsRunOutput) {
      throw new Error(`Action '${actionId}' does not accept a saved run (runOutputUri).`);
    }
    const execution = await runPromptWorkflow(workflow, options);
    if (!execution) {
      return { status: "cancelled", actionId };
    }
    return {
      status: "completed", actionId, output: execution.output, outputUri: execution.outputFile.toString(),
      model: execution.metadata.modelName, followUps: execution.metadata.followUps
    };
  } catch (error) {
    if (options.cancellationToken?.isCancellationRequested || error instanceof vscode.CancellationError) {
      return { status: "cancelled", actionId };
    }
    return { status: "failed", actionId, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function showActionResult(result: ActionResult): Promise<void> {
  if (result.status === "failed") {
    const message = `CMSIS-Dev Action failed: ${result.message}`;
    if (result.actionId === AUTO_REBASE_ACTION_ID && result.outputUri) {
      const receipt = vscode.Uri.parse(result.outputUri);
      void vscode.window.showErrorMessage(message, "Open Receipt").then((choice) => {
        if (choice === "Open Receipt") return vscode.commands.executeCommand("cmsisDev.openRunOutputPreview", receipt, true);
      });
    } else {
      void vscode.window.showErrorMessage(message);
    }
    return;
  }
  if (result.status === "cancelled") {
    return;
  }
  if (result.output) {
    await vscode.env.clipboard.writeText(result.output);
  }
  if (result.outputUri) {
    await vscode.commands.executeCommand("cmsisDev.openRunOutputPreview", vscode.Uri.parse(result.outputUri), true);
  }
  if (result.message) {
    if (result.status === "needs-attention" && result.rebaseRecoveryRoot) {
      const { rebaseRecoveryRoot, outputUri, output } = result;
      const continueLabel = "Continue Rebase in Chat";
      void vscode.window.showWarningMessage(result.message, continueLabel).then((choice) => {
        if (choice === continueLabel) {
          return vscode.commands.executeCommand("cmsisDev.continueRebaseInChat", outputUri ? vscode.Uri.parse(outputUri) : undefined, rebaseRecoveryRoot, output ?? "");
        }
      });
    } else if (result.status === "needs-attention") {
      void vscode.window.showWarningMessage(result.message);
    } else {
      void vscode.window.showInformationMessage(result.message);
    }
  }
}
