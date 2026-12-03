import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import * as vscode from "vscode";
import { ACTIONS_TOOL_NAME, type ActionsTool } from "./actionsTool";

const LOOPBACK = "127.0.0.1";
const PORT_KEY = "cmsisDev.actionsMcp.port";
const ENDPOINT = "/mcp";

export class ActionsMcp implements vscode.Disposable {
  private listener?: http.Server;
  private starting?: Promise<number>;
  private configuring = false;
  private disposed = false;
  private readonly declaration: Tool;
  private readonly tokenKey: string;

  constructor(private readonly context: vscode.ExtensionContext, private readonly actions: ActionsTool) {
    const contribution = context.extension.packageJSON.contributes.languageModelTools.find(
      (item: { name: string }) => item.name === ACTIONS_TOOL_NAME
    );
    this.declaration = {
      name: ACTIONS_TOOL_NAME, title: contribution.displayName,
      description: contribution.modelDescription, inputSchema: contribution.inputSchema
    };
    this.tokenKey = `cmsisDev.actionsMcp.token:${context.storageUri?.toString() ?? "window"}`;
  }

  async restore(): Promise<void> {
    const port = this.context.workspaceState.get<number>(PORT_KEY);
    if (port && vscode.workspace.isTrusted && !vscode.env.remoteName) {
      const token = await this.context.secrets.get(this.tokenKey);
      if (token && !this.configuring && this.context.workspaceState.get<number>(PORT_KEY) === port) {
        await this.ensureListening(port, token);
      }
    }
  }

  async configure(): Promise<void> {
    if (!vscode.workspace.isTrusted || !this.context.storageUri || vscode.env.remoteName) {
      throw new Error("Open a trusted local workspace to connect Codex to CMSIS-Dev Actions.");
    }
    if (this.configuring) return;
    this.configuring = true;
    try {
      await this.configureEndpoint();
    } finally {
      this.configuring = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.closeListener();
  }

  private async configureEndpoint(): Promise<void> {
    const previousPort = this.context.workspaceState.get<number>(PORT_KEY);
    const copy = "Copy Codex Configuration";
    const disable = "Disable";
    const picked = await vscode.window.showQuickPick(previousPort ? [copy, disable] : [copy], {
      title: "CMSIS-Dev: Codex Actions",
      placeHolder: "Connect local Codex sessions to this VS Code workspace"
    });
    if (picked === disable) {
      await this.starting?.catch(() => undefined);
      this.closeListener();
      await this.context.workspaceState.update(PORT_KEY, undefined);
      await this.context.secrets.delete(this.tokenKey);
      return;
    }
    if (picked !== copy) return;

    const token = await this.context.secrets.get(this.tokenKey) ?? randomBytes(32).toString("hex");
    const port = await this.ensureListening(previousPort ?? 0, token);
    await this.context.secrets.store(this.tokenKey, token);
    await this.context.workspaceState.update(PORT_KEY, port);
    await vscode.env.clipboard.writeText([
      "[mcp_servers.cmsis_dev]",
      `url = "http://${LOOPBACK}:${port}${ENDPOINT}"`,
      `http_headers = { Authorization = "Bearer ${token}" }`,
      "tool_timeout_sec = 900",
      "",
      "[mcp_servers.cmsis_dev.tools.cmsisDevActions]",
      "output_token_limit = 20000",
      ""
    ].join("\n"));
    void vscode.window.showInformationMessage("CMSIS-Dev copied the configuration. Add it to the Codex configuration for this workspace and reconnect Codex.");
  }

  private ensureListening(port: number, token: string): Promise<number> {
    this.starting ??= this.listen(port, token).finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async listen(port: number, token: string): Promise<number> {
    if (this.disposed) throw new Error("The CMSIS-Dev extension is closing.");
    const current = this.listener?.address();
    if (current && typeof current === "object") return current.port;

    const listener = http.createServer((request, response) => {
      void this.handle(request, response, listener, token).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    this.listener = listener;
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(port, LOOPBACK, () => {
          listener.off("error", reject);
          resolve();
        });
      });
      const address = listener.address();
      if (this.disposed || !address || typeof address === "string") {
        throw new Error("The CMSIS-Dev local Actions server could not start.");
      }
      return address.port;
    } catch (error) {
      this.closeListener();
      throw error;
    }
  }

  private closeListener(): void {
    const listener = this.listener;
    this.listener = undefined;
    listener?.close();
    listener?.closeAllConnections();
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse, listener: http.Server, token: string): Promise<void> {
    const address = listener.address();
    const host = address && typeof address === "object" ? `${LOOPBACK}:${address.port}` : undefined;
    if (!host || request.headers.host !== host || request.headers.origin) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== ENDPOINT) {
      response.writeHead(404).end();
      return;
    }
    const authorization = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      response.writeHead(401).end();
      return;
    }
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "POST") {
      // The loopback server uses stateless JSON responses and offers no SSE stream.
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const server = new Server({ name: "cmsis-dev", version: this.context.extension.packageJSON.version }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [this.declaration] }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      if (params.name !== ACTIONS_TOOL_NAME) return { isError: true, content: [{ type: "text", text: "Unknown CMSIS-Dev tool." }] };
      const cancellation = new vscode.CancellationTokenSource();
      const cancel = () => cancellation.cancel();
      const disconnect = () => { if (!response.writableFinished) cancel(); };
      signal.addEventListener("abort", cancel, { once: true });
      response.once("close", disconnect);
      if (signal.aborted || response.destroyed) cancel();
      try {
        const text = await this.actions.execute(params.arguments, cancellation.token, undefined, true);
        return { content: [{ type: "text", text }] };
      } finally {
        signal.removeEventListener("abort", cancel);
        response.off("close", disconnect);
        cancellation.dispose();
      }
    });
    response.once("close", () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  }
}
