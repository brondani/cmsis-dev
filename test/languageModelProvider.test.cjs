const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

async function withModelRouting(run) {
  const providerPath = require.resolve('../out/languageModelProvider');
  const originalLoad = Module._load;
  const originalFetch = global.fetch;
  const state = { output: [], requests: [] };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (key, fallback) => key === 'languageModelProvider.requestDiagnostics' ? 'off' : fallback }) },
    LanguageModelToolCallPart: class { constructor(callId, name, input) { Object.assign(this, { callId, name, input }); } }
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === providerPath && request === 'vscode') return vscode;
    if (parent?.filename === providerPath && request === './secrets') return { getLanguageModelProviderApiKey: async () => 'test-key' };
    if (parent?.filename === providerPath && request === './reasoningEffort') return {
      getConfiguredReasoningEffort: () => undefined, readReasoningEffortFromModelOptions: () => undefined
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  global.fetch = async (url, init) => {
    if (state.fetch) return state.fetch(url, init);
    state.requests.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ output: state.output }) };
  };
  delete require.cache[providerPath];
  try { await run(require(providerPath), state); }
  finally {
    Module._load = originalLoad;
    global.fetch = originalFetch;
    delete require.cache[providerPath];
    }
}

test('proxy passes Action launch and continuation arguments through without substituting a model', async () => {
  await withModelRouting(async ({ CmsisDevLanguageModelProvider }, state) => {
    state.output = [
      { type: 'function_call', call_id: 'run', name: 'cmsisDevActions', arguments: JSON.stringify({ operation: 'run', actionId: 'custom', requestId: 'launch-id' }) },
      { type: 'function_call', call_id: 'list', name: 'cmsisDevActions', arguments: JSON.stringify({ operation: 'list' }) },
      { type: 'function_call', call_id: 'other', name: 'otherTool', arguments: JSON.stringify({ value: 'unchanged' }) }
    ];
    const invoke = async (modelId) => {
      const parts = [];
      await CmsisDevLanguageModelProvider.prototype.provideLanguageModelChatResponse.call(
        {}, { id: modelId }, [], {}, { report: (part) => parts.push(part) },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
      );
      assert.deepEqual(parts[0].input, { operation: 'run', actionId: 'custom', requestId: 'launch-id' });
      assert.deepEqual(parts[1].input, { operation: 'list' });
      assert.deepEqual(parts[2].input, { value: 'unchanged' });
    };
    await Promise.all(['gpt-6-sol', 'gpt-6-astra'].map(invoke));
    assert.deepEqual(state.requests.map((request) => request.model), ['gpt-6-sol', 'gpt-6-astra']);
  });
});

test('proxy model requests distinguish network, certificate, and key errors', async () => {
  await withModelRouting(async ({ CmsisDevLanguageModelProvider }, state) => {
    const request = () => CmsisDevLanguageModelProvider.prototype.provideLanguageModelChatResponse.call(
      {}, { id: 'gpt-6-sol' }, [], {}, { report() {} },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
    );

    state.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) }); };
    await assert.rejects(request, /check that host's Arm network or VPN connection/i);
    state.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }) }); };
    await assert.rejects(request, /check the Arm root CA/i);
    for (const [status, message] of [[401, /rejected the key/], [403, /Arm network zone/]]) {
      state.fetch = async () => ({ ok: false, status, json: async () => ({ error: { message: 'provider error' } }) });
      await assert.rejects(request, message);
    }
  });
});
