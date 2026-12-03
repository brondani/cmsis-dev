const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

async function withBridge(run) {
  const modulePath = require.resolve('../out/actionsMcp');
  const values = new Map();
  const secrets = new Map();
  const calls = [];
  const state = { choice: 'Copy Codex Configuration', clipboard: '' };
  const manifest = require('../package.json');
  const vscode = {
    workspace: { isTrusted: true },
    env: { clipboard: { writeText: async (text) => { state.clipboard = text; } } },
    window: { showQuickPick: async () => state.choice, showInformationMessage() {} },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    }
  };
  const context = {
    extension: { packageJSON: manifest },
    storageUri: new URL('file:///test-workspace'),
    secrets: { get: async (key) => secrets.get(key), store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    workspaceState: { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) }
  };
  const tool = { execute: async (...args) => { calls.push(args); return JSON.stringify({ status: 'completed' }); } };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && request === 'vscode') return vscode;
    if (parent?.filename === modulePath && request === './actionsTool') return { ACTIONS_TOOL_NAME: 'cmsisDevActions' };
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  const { ActionsMcp } = require(modulePath);
  const instances = [];
  const create = () => {
    const bridge = new ActionsMcp(context, tool);
    instances.push(bridge);
    return bridge;
  };
  try { await run(create, { calls, secrets, values, state, vscode, manifest }); }
  finally {
    for (const bridge of instances) bridge.dispose();
    delete require.cache[modulePath];
    Module._load = originalLoad;
  }
}

function readConfig(config) {
  return {
    url: new URL(config.match(/^url = "([^"]+)"/m)[1]),
    Authorization: config.match(/Authorization = "([^"]+)"/)[1]
  };
}

test('a standard MCP client uses the same Action schema and confirmed dispatcher', async () => {
  await withBridge(async (create, { calls, state, manifest }) => {
    const bridge = create();
    await bridge.configure();
    const { url, Authorization } = readConfig(state.clipboard);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization, Origin: 'https://other.invalid' } })).status, 403);
    assert.equal((await fetch(new URL('/other', url), { headers: { Authorization } })).status, 404);
    const client = new Client({ name: 'cmsis-test', version: '1' });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization } } });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['cmsisDevActions']);
      assert.deepEqual(tools[0].inputSchema, manifest.contributes.languageModelTools[0].inputSchema);
      const args = { operation: 'continue', continuation: 'session-local-continuation', text: 'Answer from the chat' };
      const result = await client.callTool({ name: 'cmsisDevActions', arguments: args });
      assert.equal(JSON.parse(result.content[0].text).status, 'completed');
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][0], args);
      assert.equal(calls[0][1].isCancellationRequested, false);
      assert.equal(calls[0][3], true, 'mutating runs require editor confirmation');
    } finally { await client.close(); }
  });
});

test('Codex registration is per-workspace, restores its endpoint and can be disabled', async () => {
  await withBridge(async (create, { state, secrets, vscode }) => {
    const first = create();
    vscode.workspace.isTrusted = false;
    await assert.rejects(first.configure(), /trusted local workspace/);
    vscode.workspace.isTrusted = true;
    await first.configure();
    const connection = readConfig(state.clipboard);
    assert.equal(secrets.size, 1);
    first.dispose();

    const restored = create();
    await restored.restore();
    // The listener has the original address and secret after a restart.
    const response = await fetch(connection.url, { headers: { Authorization: connection.Authorization, Accept: "text/event-stream" } });
    assert.equal(response.status, 405);
    state.choice = 'Disable';
    await restored.configure();
    assert.equal(secrets.size, 0);
    await assert.rejects(fetch(connection.url), /fetch failed/);
  });
});
