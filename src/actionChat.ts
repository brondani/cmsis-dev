import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { ActionRunOptions } from "./actionsService";
import { fitTextPage } from "./actionConversation";

const LAUNCH_TIMEOUT_MS = 5 * 60 * 1000;
type Launch = { actionId: string; options: ActionRunOptions } | { context: string; offset: number };
const pendingLaunches = new Map<string, { launch: Launch; timeout: NodeJS.Timeout }>();

export interface ChatHandoffPage {
  status: "handoff";
  context: string;
  nextRequestId?: string;
}

async function submitChatTurn(query: string): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.chat.open", {
    query, isPartialQuery: false, preserveInput: true
  });
}

function rememberLaunch(requestId: string, launch: Launch): void {
  const timeout = setTimeout(() => pendingLaunches.delete(requestId), LAUNCH_TIMEOUT_MS);
  timeout.unref();
  pendingLaunches.set(requestId, { launch, timeout });
}

async function sendLaunch(summary: string, launch: Launch): Promise<void> {
  const requestId = randomUUID();
  rememberLaunch(requestId, launch);
  const request = "actionId" in launch
    ? { operation: "run", actionId: launch.actionId, requestId }
    : { operation: "read-handoff", requestId };
  try {
    await submitChatTurn(`${summary} First call cmsisDevActions with ${JSON.stringify(request)}.`);
  } catch (error) {
    discardLaunch(requestId);
    throw error;
  }
}

export async function requestActionInChat(actionId: string, options: ActionRunOptions = {}): Promise<void> {
  await sendLaunch(`Run the CMSIS-Dev Action ${JSON.stringify(actionId)}.`, { actionId, options });
}

export async function requestChatHandoff(summary: string, context: string): Promise<void> {
  await sendLaunch(summary, { context, offset: 0 });
}

export async function readChatHandoff(requestId: string, fits: (page: ChatHandoffPage) => Promise<boolean>): Promise<ChatHandoffPage> {
  const launch = pendingLaunches.get(requestId)?.launch;
  if (!launch || !("context" in launch)) {
    throw new Error("This Chat handoff is invalid, expired, or already used. Launch it again from VS Code.");
  }
  discardLaunch(requestId);
  const nextRequestId = randomUUID();
  const { page, nextOffset } = await fitTextPage(launch.context, launch.offset, (context, hasMore): ChatHandoffPage => ({
    status: "handoff", context, nextRequestId: hasMore ? nextRequestId : undefined
  }), fits);
  if (page.nextRequestId) rememberLaunch(nextRequestId, { context: launch.context, offset: nextOffset });
  return page;
}

export function claimActionLaunch(actionId: string, requestId: string): ActionRunOptions {
  const launch = pendingLaunches.get(requestId)?.launch;
  if (!launch || !("actionId" in launch) || launch.actionId !== actionId) {
    throw new Error("This CMSIS-Dev Action launch is invalid, expired, or already used. Launch it again from VS Code.");
  }
  discardLaunch(requestId);
  return launch.options;
}

export function clearPendingActionLaunches(): void {
  for (const id of pendingLaunches.keys()) discardLaunch(id);
}

function discardLaunch(id: string): void {
  const launch = pendingLaunches.get(id);
  if (launch) clearTimeout(launch.timeout);
  pendingLaunches.delete(id);
}
