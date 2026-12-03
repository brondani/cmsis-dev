import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { ActionResult } from "./actionsService";

export type RequestActionText = (prompt: string, token?: vscode.CancellationToken) => Promise<string>;
export const ACTIVE_CHAT_LABEL = "Active Chat";

type Generation = { prompt: string; resolve(text: string): void; reject(error: Error): void };
type ActionEvent = ActionResult | Generation;

const CONTINUATION_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PAGE_CHARACTERS = 12_000;

export async function fitTextPage<T>(
  text: string, offset: number, buildPage: (part: string, hasMore: boolean) => T,
  fits: (page: T) => Promise<boolean>
): Promise<{ page: T; nextOffset: number }> {
  // Iterate by code point so a page never splits a surrogate pair.
  const prefix = text.slice(offset, offset + MAX_PAGE_CHARACTERS + 1);
  const characters = Array.from(offset + prefix.length < text.length ? prefix.replace(/[\uD800-\uDBFF]$/, "") : prefix);
  let size = Math.min(characters.length, MAX_PAGE_CHARACTERS);
  while (size > 0) {
    const part = characters.slice(0, size).join("");
    const nextOffset = offset + part.length;
    const page = buildPage(part, nextOffset < text.length);
    if (await fits(page)) return { page, nextOffset };
    size = Math.floor(size / 2);
  }
  throw new Error("The chat tool budget could not fit the requested context.");
}

export interface ActionPromptPage {
  status: "awaiting-chat";
  continuation: string;
  hasMore: boolean;
  prompt: string;
}

interface Continuation {
  action: ActionConversation;
  generation: Generation;
  offset: number;
  timeout: NodeJS.Timeout;
}

// Each Action owns its pending prompt and cancellation state. The chat owns its history.
class ActionConversation {
  readonly cancellation = new vscode.CancellationTokenSource();
  private nextEvent!: Promise<ActionEvent>;
  private publish!: (event: ActionEvent) => void;
  private complete!: (result: ActionResult) => void;
  readonly result = new Promise<ActionResult>((resolve) => { this.complete = resolve; });
  private generation?: Generation;

  constructor() {
    this.prepareNextEvent();
  }

  readonly requestText: RequestActionText = async (prompt, token) => {
    if (token?.isCancellationRequested) this.cancel();
    if (this.cancellation.token.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
    if (this.generation) throw new Error("This Action is already waiting for a chat answer.");
    const subscription = token?.onCancellationRequested(() => this.cancel());
    try {
      return await new Promise((resolve, reject) => {
        const generation = { prompt, resolve, reject };
        this.generation = generation;
        this.publish(generation);
      });
    } finally {
      subscription?.dispose();
    }
  };

  accept(generation: Generation, text: string): void {
    this.prepareNextEvent();
    this.generation = undefined;
    generation.resolve(text);
  }

  finish(result: ActionResult): void {
    this.publish(result);
    this.complete(result);
    this.cancellation.dispose();
  }

  cancel(): void {
    this.cancellation.cancel();
    if (this.generation) {
      const generation = this.generation;
      this.generation = undefined;
      generation.reject(new vscode.CancellationError());
    }
  }

  async wait(token: vscode.CancellationToken): Promise<ActionEvent> {
    const subscription = token.onCancellationRequested(() => this.cancel());
    try {
      if (token.isCancellationRequested) this.cancel();
      return await this.nextEvent;
    } finally {
      subscription.dispose();
    }
  }

  private prepareNextEvent(): void {
    this.nextEvent = new Promise((resolve) => { this.publish = resolve; });
  }
}

export class ActionConversations implements vscode.Disposable {
  private readonly continuations = new Map<string, Continuation>();
  private readonly running = new Set<ActionConversation>();

  async start(
    actionId: string,
    run: (requestText: RequestActionText, token: vscode.CancellationToken) => Promise<ActionResult>,
    token: vscode.CancellationToken,
    fits: (page: ActionPromptPage) => Promise<boolean>
  ): Promise<ActionResult | ActionPromptPage> {
    const action = new ActionConversation();
    this.running.add(action);
    if (token.isCancellationRequested) action.cancel();
    void run(action.requestText, action.cancellation.token).catch((error: unknown): ActionResult => ({
      status: action.cancellation.token.isCancellationRequested ? "cancelled" : "failed", actionId,
      message: error instanceof Error ? error.message : String(error)
    })).then((result) => {
      this.running.delete(action);
      action.finish(result);
    });
    return this.waitForStep(action, token, fits);
  }

  async resume(
    id: string, text: string | undefined, token: vscode.CancellationToken,
    fits: (page: ActionPromptPage) => Promise<boolean>
  ): Promise<ActionResult | ActionPromptPage> {
    const continuation = this.continuations.get(id);
    if (!continuation) throw new Error("The Action continuation has expired or was already used. Check the Actions view and Git status before retrying.");
    const { action, generation, offset, timeout } = continuation;
    const hasMore = offset < generation.prompt.length;
    if (hasMore && text !== undefined) throw new Error("Read the remaining prompt pages before submitting an answer.");
    if (!hasMore && text === undefined) throw new Error("Supply the requested answer to finish this step.");
    if (token.isCancellationRequested) {
      return this.cancel(id);
    }
    this.continuations.delete(id);
    clearTimeout(timeout);
    if (hasMore) {
      return this.page(action, generation, offset, token, fits);
    }
    if (action.cancellation.token.isCancellationRequested) return action.result;
    action.accept(generation, text ?? "");
    return this.waitForStep(action, token, fits);
  }

  async cancel(id: string): Promise<ActionResult> {
    const continuation = this.continuations.get(id);
    if (!continuation) throw new Error("The Action continuation has expired or was already used.");
    this.continuations.delete(id);
    clearTimeout(continuation.timeout);
    continuation.action.cancel();
    return continuation.action.result;
  }

  dispose(): void {
    for (const { timeout } of this.continuations.values()) clearTimeout(timeout);
    this.continuations.clear();
    for (const action of this.running) action.cancel();
  }

  private async waitForStep(
    action: ActionConversation, token: vscode.CancellationToken, fits: (page: ActionPromptPage) => Promise<boolean>
  ): Promise<ActionResult | ActionPromptPage> {
    const event = await action.wait(token);
    return "status" in event ? event : this.page(action, event, 0, token, fits);
  }

  private async page(
    action: ActionConversation, generation: Generation, offset: number,
    token: vscode.CancellationToken, fits: (page: ActionPromptPage) => Promise<boolean>
  ): Promise<ActionPromptPage | ActionResult> {
    try {
      const continuation = randomUUID();
      const { page, nextOffset } = await fitTextPage(generation.prompt, offset, (prompt, hasMore): ActionPromptPage => ({
        status: "awaiting-chat", continuation, hasMore, prompt
      }), fits);
      if (token.isCancellationRequested || action.cancellation.token.isCancellationRequested) throw new vscode.CancellationError();
      const timeout = setTimeout(() => {
        this.continuations.delete(continuation);
        action.cancel();
      }, CONTINUATION_TIMEOUT_MS);
      timeout.unref();
      this.continuations.set(continuation, { action, generation, offset: nextOffset, timeout });
      return page;
    } catch (error) {
      action.cancel();
      // The workflow may already have changed Git state. Let it report its actual result.
      const result = await action.result;
      const message = error instanceof Error ? error.message : String(error);
      return { ...result, message: [result.message, message].filter(Boolean).join("\n") };
    }
  }
}
