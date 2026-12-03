import * as vscode from "vscode";
import { z } from "zod";
import { ActionConversations } from "./actionConversation";
import { claimActionLaunch, clearPendingActionLaunches, readChatHandoff } from "./actionChat";
import { listActions, runAction, showActionResult } from "./actionsService";
import { COMMIT_ACTION_ID } from "./commitActionDefinition";
import { AUTO_REBASE_ACTION_ID, CREATE_DEMO_ACTION_ID, START_WORK_ACTION_ID, TRANSCRIBE_ACTION_ID } from "./actionDefinitions";

export const ACTIONS_TOOL_NAME = "cmsisDevActions";

const actionRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list") }).strict(),
  z.object({ operation: z.literal("read-handoff"), requestId: z.string().uuid() }).strict(),
  z.object({
    operation: z.literal("run"),
    actionId: z.string().min(1),
    requestId: z.string().uuid().optional(),
    inputs: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.union([z.string(), z.number()]))])).optional(),
    additionalInstructions: z.string().optional(),
    runOutputUri: z.string().min(1).optional()
  }).strict(),
  z.object({ operation: z.literal("continue"), continuation: z.string().uuid(), text: z.string().trim().min(1).max(240_000).optional() }).strict(),
  z.object({ operation: z.literal("cancel"), continuation: z.string().uuid() }).strict()
]);

type ActionsToolInput = z.infer<typeof actionRequestSchema>;

function confirmation(actionId: string): { title: string; message: string } {
  const effects: Record<string, string> = {
    [COMMIT_ACTION_ID]: "Commit Changes proposes files and a message, then creates a local commit after you review and confirm.",
    [AUTO_REBASE_ACTION_ID]: "Auto Rebase saves local changes, fetches and rebases onto the remote default branch, and attempts to restore local changes. It retains recovery copies.",
    [START_WORK_ACTION_ID]: "Start Work fetches the remote base and creates a local branch in each selected checkout. Dirty checkouts ask about retaining a stash.",
    [TRANSCRIBE_ACTION_ID]: "Transcribe Audio sends the selected recording to the configured transcription provider and supplies the transcript to this chat for summarization.",
    [CREATE_DEMO_ACTION_ID]: "Create Demo saves a storyboard from a pull request or Git revision and includes issues referenced by the pull request. It can use the bundled editor or an optional VSIX.",
    "review-changes": "Review Changes may stage an unambiguous change. Ambiguous selections and partially staged files require confirmation."
  };
  return {
    title: "Run CMSIS-Dev Action",
    message: [`Run ${actionId} in this chat?`, effects[actionId] ?? "The Action may read local files or GitHub context and save an output for review.", "Publishing uses separate commands."].join(" ")
  };
}

export class ActionsTool implements vscode.LanguageModelTool<ActionsToolInput>, vscode.Disposable {
  private readonly conversations = new ActionConversations();

  constructor(private readonly storagePath: string) {}

  prepareInvocation({ input }: vscode.LanguageModelToolInvocationPrepareOptions<ActionsToolInput>): vscode.PreparedToolInvocation {
    const request = actionRequestSchema.parse(input);
    switch (request.operation) {
      case "list": return { invocationMessage: "Listing CMSIS-Dev Actions" };
      case "read-handoff": return { invocationMessage: "Reading saved run context" };
      case "continue": return { invocationMessage: "Continuing CMSIS-Dev Action" };
      case "cancel": return { invocationMessage: "Cancelling CMSIS-Dev Action" };
      case "run": return {
        invocationMessage: `Running CMSIS-Dev Action ${request.actionId}`,
        confirmationMessages: confirmation(request.actionId)
      };
    }
  }

  async invoke(options: vscode.LanguageModelToolInvocationOptions<ActionsToolInput>, token: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(await this.execute(options.input, token, options.tokenizationOptions))
    ]);
  }

  async execute(
    input: unknown, token: vscode.CancellationToken, tokenization?: vscode.LanguageModelToolTokenizationOptions, confirmInEditor = false
  ): Promise<string> {
    let result: Record<string, unknown>;
    let actionId: string | undefined;
    const fits = async (page: object) => {
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      const serialized = JSON.stringify(page);
      const withinBudget = serialized.length <= 16_000
        && (!tokenization || await tokenization.countTokens(serialized, token) <= tokenization.tokenBudget);
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      return withinBudget;
    };
    try {
      const request = actionRequestSchema.parse(input);
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      switch (request.operation) {
        case "list":
          result = { status: "completed", actions: await listActions() };
          break;
        case "read-handoff":
          return JSON.stringify(await readChatHandoff(request.requestId, fits));
        case "continue":
          result = { ...await this.conversations.resume(request.continuation, request.text, token, fits) };
          break;
        case "cancel":
          result = { ...await this.conversations.cancel(request.continuation) };
          break;
        case "run": {
          actionId = request.actionId;
          if (request.requestId && (request.inputs || request.additionalInstructions || request.runOutputUri)) {
            throw new Error("A VS Code launch already carries its own inputs. Pass only its actionId and requestId.");
          }
          const options = request.requestId ? claimActionLaunch(actionId, request.requestId) : {
            inputs: request.inputs, additionalInstructions: request.additionalInstructions,
            presetRunOutputUri: request.runOutputUri ? parseRunOutputUri(request.runOutputUri) : undefined
          };
          if (confirmInEditor) {
            const { title, message } = confirmation(actionId);
            const choice = await vscode.window.showWarningMessage(title, { modal: true, detail: message }, "Run Action");
            if (choice !== "Run Action" || token.isCancellationRequested) throw new vscode.CancellationError();
          }
          const id = actionId;
          result = { ...await this.conversations.start(id, async (requestText, cancellationToken) => {
            let progress: vscode.Disposable | undefined;
            const outcome = await runAction(id, this.storagePath, {
              ...options, requestText, cancellationToken, interactive: Boolean(request.requestId),
              onStatus: (message) => {
                progress?.dispose();
                progress = vscode.window.setStatusBarMessage(message);
              }
            }).finally(() => progress?.dispose());
            if (request.requestId) {
              try {
                await showActionResult(outcome);
              } catch (error) {
                void vscode.window.showWarningMessage(`Could not present the Action output in VS Code: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            return outcome;
          }, token, fits) };
          break;
        }
      }
    } catch (error) {
      result = token.isCancellationRequested || error instanceof vscode.CancellationError
        ? { status: "cancelled", actionId }
        : { status: "failed", actionId, message: error instanceof Error ? error.message : String(error) };
    }
    if (result.status === "awaiting-chat") return JSON.stringify(result);
    if (result.outputUri) delete result.output; // The saved result is already available through its URI.
    return serializeToolResult(result, tokenization, token);
  }

  dispose(): void {
    clearPendingActionLaunches();
    this.conversations.dispose();
  }
}

function parseRunOutputUri(value: string): vscode.Uri {
  const uri = vscode.Uri.parse(value, true);
  if (uri.scheme !== "file") {
    throw new Error("runOutputUri must be a local file URI for a saved CMSIS-Dev run.");
  }
  return uri;
}

export async function serializeToolResult(
  result: Record<string, unknown>,
  tokenization: vscode.LanguageModelToolTokenizationOptions | undefined,
  token: vscode.CancellationToken
): Promise<string> {
  const maxCharacters = 48000;
  const budget = tokenization ? Math.max(0, tokenization.tokenBudget) : undefined;
  const fits = async (text: string) => {
    if (text.length > maxCharacters) {
      return false;
    }
    if (budget === undefined) {
      return true;
    }
    try {
      return await tokenization!.countTokens(text, token.isCancellationRequested ? undefined : token) <= budget;
    } catch (error) {
      if (!token.isCancellationRequested) {
        throw error;
      }
      return await tokenization!.countTokens(text) <= budget;
    }
  };
  const full = JSON.stringify(result);
  if (await fits(full)) {
    return full;
  }
  const bounded: Record<string, unknown> = { ...result, truncated: true };
  delete bounded.output;
  delete bounded.actions;
  const expandable = typeof result.output === "string" ? result.output : Array.isArray(result.actions) ? result.actions : undefined;
  let best = JSON.stringify(bounded);
  if (!await fits(best)) {
    for (const envelope of [
      { status: result.status, actionId: result.actionId, outputUri: result.outputUri, truncated: true },
      { status: result.status, truncated: true },
      { truncated: true },
      {}
    ]) {
      const text = JSON.stringify(envelope);
      if (await fits(text)) {
        return text;
      }
    }
    return "";
  }
  if (expandable) {
    let low = 0;
    let high = Math.min(expandable.length, maxCharacters);
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = JSON.stringify({ ...bounded, [typeof expandable === "string" ? "output" : "actions"]: expandable.slice(0, middle) });
      if (await fits(candidate)) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
  }
  return best;
}
