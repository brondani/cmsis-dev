const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { randomUUID } = require('node:crypto');

class CancellationError extends Error {}
class CancellationTokenSource {
  constructor() {
    this.listeners = new Set();
    this.token = {
      isCancellationRequested: false,
      onCancellationRequested: (handler) => {
        this.listeners.add(handler);
        return { dispose: () => this.listeners.delete(handler) };
      }
    };
  }
  cancel() {
    if (this.token.isCancellationRequested) return;
    this.token.isCancellationRequested = true;
    for (const listener of this.listeners) listener();
  }
  dispose() { this.listeners.clear(); }
}
const token = new CancellationTokenSource().token;
const decode = (result) => JSON.parse(result.content[0].value);

async function withTool(run) {
  const paths = ['actionsTool', 'actionConversation', 'actionChat', 'runOutputChat'].map((name) => require.resolve(`../out/${name}`));
  const originalLoad = Module._load;
  const state = { runs: [], launches: [], presentations: [], confirmations: [] };
  const vscode = {
    CancellationError, CancellationTokenSource, Uri: { parse: (uri) => ({ scheme: new URL(uri).protocol.slice(0, -1), uri }) },
    LanguageModelToolResult: class { constructor(content) { this.content = content; } },
    LanguageModelTextPart: class { constructor(value) { this.value = value; } },
    commands: { executeCommand: async (name, options) => {
      state.launches.push({ name, options });
      if (state.launchError) throw state.launchError;
    } },
    window: { showWarningMessage: async (...args) => { state.confirmations.push(args); return state.confirmationChoice; } }
  };
  Module._load = function (request, parent, isMain) {
    if (paths.includes(parent?.filename) && request === 'vscode') return vscode;
    if (parent?.filename === paths[0] && request === './actionsService') return {
      listActions: async () => [{ id: 'custom' }, { id: 'start-work' }],
      runAction: async (id, storage, options) => {
        state.runs.push({ id, storage, options });
        if (state.runner) return state.runner(id, options);
        return { status: 'completed', actionId: id, output: 'Done', outputUri: 'file:///run.md', followUps: ['openReasoning'] };
      },
      showActionResult: async (result) => state.presentations.push(result)
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  for (const path of paths) delete require.cache[path];
  let tool;
  try {
    const { ActionsTool, serializeToolResult } = require(paths[0]);
    const { requestActionInChat, requestChatHandoff } = require(paths[2]);
    tool = new ActionsTool('storage');
    const invoke = async (input, callToken = token, tokenizationOptions) =>
      decode(await tool.invoke({ input, tokenizationOptions }, callToken));
    await run({ tool, invoke, requestActionInChat, requestChatHandoff, serializeToolResult }, state);
  } finally {
    tool?.dispose();
    Module._load = originalLoad;
    for (const path of paths) delete require.cache[path];
  }
}

function launchRequest(launch) {
  return JSON.parse(launch.options.query.match(/ (?:with|using) (\{[^\n]*?\})\./)[1]);
}

test('discovery and preparation are read-only and disclose Action side effects', async () => {
  await withTool(async ({ tool, invoke }, state) => {
    const result = await invoke({ operation: 'list' });
    assert.deepEqual(result.actions.map((action) => action.id), ['custom', 'start-work']);
    for (const [actionId, message] of [
      ['start-work', /creates a local branch/],
      ['commit-changes', /review and confirm/],
      ['auto-rebase', /recovery copies/],
      ['transcribe-audio', /transcription provider/],
      ['create-demo', /storyboard/],
      ['review-changes', /may stage/]
    ]) {
      const prepared = tool.prepareInvocation({ input: { operation: 'run', actionId } });
      assert.match(prepared.confirmationMessages.message, message);
    }
    assert.equal(tool.prepareInvocation({ input: { operation: 'continue', continuation: randomUUID() } }).confirmationMessages, undefined);
    assert.deepEqual(state.runs, []);
  });
});

test('VS Code uses ordinary turns for every launch and keeps inputs private and invocation-scoped', async () => {
  await withTool(async ({ invoke, requestActionInChat }, state) => {
    const actions = ['start-work', 'custom', 'plan-next-steps', 'commit-changes', 'auto-rebase', 'transcribe-audio', 'create-demo'];
    await Promise.all(actions.map((id) => requestActionInChat(id, { presetRunOutputUri: `private-${id}` })));
    assert.equal(state.runs.length, 0);
    for (const launch of state.launches) {
      assert.equal(launch.name, 'workbench.action.chat.open');
      assert.deepEqual(Object.keys(launch.options).sort(), ['isPartialQuery', 'preserveInput', 'query']);
      assert.equal(launch.options.isPartialQuery, false);
      assert.equal(launch.options.preserveInput, true);
      assert.doesNotMatch(launch.options.query, /@cmsis|private-/);
      assert.equal(launch.options.query.split("\n").length, 1);
      assert.match(launch.options.query, /^Run the CMSIS-Dev Action "[^"]+"\. First call cmsisDevActions with /);
    }

    const requests = state.launches.map(launchRequest).reverse();
    assert.equal((await invoke({ ...requests[0], actionId: 'other' })).status, 'failed');
    assert.equal((await invoke({ ...requests[0], inputs: { text: 'injected' } })).status, 'failed');
    const results = await Promise.all(requests.map((request) => invoke(request)));
    assert.ok(results.every((result) => result.outputUri === 'file:///run.md' && !Object.hasOwn(result, 'output')));
    for (const run of state.runs) {
      assert.equal(run.options.presetRunOutputUri, `private-${run.id}`);
      assert.equal(run.options.interactive, true);
    }
    assert.equal(state.presentations.length, actions.length);
    assert.ok(state.presentations.every((result) => result.output === 'Done'));
    assert.match((await invoke(requests[0])).message, /already used/);
    assert.equal(state.runs.length, actions.length);
  });
});

test('failed or cancelled launches have no side effects and cannot run as another action', async () => {
  await withTool(async ({ invoke, requestActionInChat }, state) => {
    state.launchError = new Error('Chat unavailable');
    await assert.rejects(requestActionInChat('commit-changes'), /Chat unavailable/);
    assert.match((await invoke(launchRequest(state.launches[0]))).message, /invalid/);
    const cancelled = new CancellationTokenSource();
    cancelled.cancel();
    assert.equal((await invoke({ operation: 'run', actionId: 'auto-rebase' }, cancelled.token)).status, 'cancelled');
    assert.deepEqual(state.runs, []);
  });
});

test('read-handoff pages the exact context and cannot claim another kind of launch or replay a page', async () => {
  await withTool(async ({ invoke, requestActionInChat, requestChatHandoff }, state) => {
    const content = 'Plan details 😀\n'.repeat(500);
    await requestActionInChat('custom');
    await requestChatHandoff('Execute the saved plan.', content);
    const action = launchRequest(state.launches[0]);
    const handoff = launchRequest(state.launches[1]);
    assert.equal(handoff.operation, 'read-handoff');
    assert.equal((await invoke({ operation: 'read-handoff', requestId: action.requestId })).status, 'failed');
    assert.equal((await invoke({ ...action, requestId: handoff.requestId })).status, 'failed');
    const budget = { tokenBudget: 600, countTokens: async (text) => text.length };
    let requestId = handoff.requestId;
    let context = '';
    do {
      const request = { operation: 'read-handoff', requestId };
      const page = await invoke(request, token, budget);
      assert.equal(page.status, 'handoff');
      assert.ok(JSON.stringify(page).length <= budget.tokenBudget);
      assert.equal((await invoke(request)).status, 'failed');
      context += page.context;
      requestId = page.nextRequestId;
    } while (requestId);
    assert.equal(context, content);
    assert.deepEqual(state.runs, []);
  });
});

test('the calling chat answers each workflow step and can use earlier Action results in subsequent runs', async () => {
  await withTool(async ({ invoke }, state) => {
    state.runner = async (actionId, { requestText }) => {
      const candidate = await requestText(`Choose a file for ${actionId}`);
      const result = await requestText(`Explain the selected file ${candidate}`);
      return { status: 'completed', actionId, output: result, outputUri: 'file:///run.md', message: `Decision: ${candidate}` };
    };
    const transcript = [];
    async function runInChat(actionId, context) {
      const selected = await invoke({ operation: 'run', actionId });
      assert.equal(selected.status, 'awaiting-chat');
      assert.equal(selected.hasMore, false);
      const confirmation = await invoke({ operation: 'continue', continuation: selected.continuation, text: context });
      assert.equal(confirmation.status, 'awaiting-chat');
      assert.match(confirmation.prompt, new RegExp(context));
      const finished = await invoke({ operation: 'continue', continuation: confirmation.continuation, text: `Decision: ${context}` });
      assert.equal(finished.status, 'completed');
      assert.equal(finished.outputUri, 'file:///run.md');
      assert.equal(finished.output, undefined);
      transcript.push(finished.message);
      assert.match((await invoke({ operation: 'continue', continuation: selected.continuation, text: 'replay' })).message, /already used/);
    }
    await runInChat('review-changes', 'driver.c');
    await runInChat('plan-next-steps', transcript[0].split(': ')[1]);
    assert.deepEqual(transcript, ['Decision: driver.c', 'Decision: driver.c']);
  });
});

test('paged prompts preserve the full evidence and enforce the tool budget before accepting text', async () => {
  await withTool(async ({ invoke }, state) => {
    const prompt = '\"??line\n'.repeat(2000);
    state.runner = async (actionId, { requestText }) => ({
      status: 'completed', actionId, output: await requestText(prompt)
    });
    const budget = { tokenBudget: 600, countTokens: async (text) => text.length };
    let page = await invoke({ operation: 'run', actionId: 'custom' }, token, budget);
    assert.equal(page.hasMore, true);
    assert.match((await invoke({ operation: 'continue', continuation: page.continuation, text: 'too early' })).message, /remaining prompt pages/);
    let joined = '';
    for (;;) {
      assert.ok(JSON.stringify(page).length <= budget.tokenBudget);
      joined += page.prompt;
      if (!page.hasMore) break;
      page = await invoke({ operation: 'continue', continuation: page.continuation }, token, budget);
    }
    assert.equal(joined, prompt);
    assert.equal((await invoke({ operation: 'continue', continuation: page.continuation, text: 'Answer' })).output, 'Answer');
  });
});

test('interleaved chat runs receive only their own requests and can cancel independently', async () => {
  await withTool(async ({ invoke }, state) => {
    state.runner = async (actionId, { requestText }) => {
      const answer = await requestText(actionId);
      return { status: 'completed', actionId, output: answer };
    };
    const [first, second] = await Promise.all(['first', 'second'].map((actionId) => invoke({ operation: 'run', actionId })));
    assert.equal(first.prompt, 'first');
    assert.equal(second.prompt, 'second');
    const cancelled = await invoke({ operation: 'cancel', continuation: first.continuation });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.actionId, 'first');
    const result = await invoke({ operation: 'continue', continuation: second.continuation, text: 'second answer' });
    assert.equal(result.output, 'second answer');
    assert.equal((await invoke({ operation: 'cancel', continuation: first.continuation })).status, 'failed');
  });
});

test('editor confirmation guards external runs and direct requests keep typed input and saved URI', async () => {
  await withTool(async ({ tool }, state) => {
    const input = {
      operation: 'run', actionId: 'plan-next-steps', runOutputUri: 'file:///proof.md',
      inputs: { issue: { owner: 'org', repo: 'repo', issueNumber: 3 } }, additionalInstructions: 'Use the earlier decision'
    };
    assert.equal(JSON.parse(await tool.execute(input, token, undefined, true)).status, 'cancelled');
    assert.deepEqual(state.runs, []);
    state.confirmationChoice = 'Run Action';
    const result = JSON.parse(await tool.execute(input, token, undefined, true));
    assert.deepEqual(result.followUps, ['openReasoning']);
    assert.equal(result.outputUri, 'file:///run.md');
    assert.equal(result.output, undefined);
    const { storage, options } = state.runs[0];
    assert.equal(storage, 'storage');
    assert.deepEqual(options.inputs, input.inputs);
    assert.equal(options.additionalInstructions, input.additionalInstructions);
    assert.equal(options.presetRunOutputUri.uri, input.runOutputUri);
    assert.equal(options.interactive, false);
  });
});

test('invalid input, invented models and nonlocal run URIs cannot execute an Action', async () => {
  await withTool(async ({ invoke }, state) => {
    for (const input of [
      { operation: 'list', modelId: 'gpt-6-sol' },
      { operation: 'run', actionId: 'custom', modelId: 'gpt-6-sol' },
      { operation: 'run' },
      { operation: 'run', actionId: 'custom', runOutputUri: 'https://example.com/run.md' },
      { operation: 'continue', continuation: 'guess', text: 'invalid' }
    ]) assert.equal((await invoke(input)).status, 'failed');
    assert.deepEqual(state.runs, []);
  });
});
test('cancellation returns a serializable result even when the tokenizer rejects cancelled tokens', async () => {
  await withTool(async ({ tool }, calls) => {
    const cancelled = { isCancellationRequested: true };
    const result = decode(await tool.invoke({
      input: { operation: 'list' },
      tokenizationOptions: { tokenBudget: 200, countTokens: async (text, token) => {
        if (token?.isCancellationRequested) throw new CancellationError();
        return text.length;
      } }
    }, cancelled));
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(calls.runs, []);
  });
});

test('large results stay valid JSON within character and token budgets while retaining the saved URI', async () => {
  await withTool(async ({ serializeToolResult }) => {
    const original = { status: 'completed', actionId: 'custom', outputUri: 'file:///full.md', model: 'Actual', output: 'x'.repeat(100000) };
    for (const budget of [140, 1000, 100000]) {
      const serialized = await serializeToolResult(original, { tokenBudget: budget, countTokens: async (text) => text.length }, token);
      assert.ok(serialized.length <= Math.min(budget, 48000));
      const result = JSON.parse(serialized);
      assert.equal(result.truncated, true);
      assert.equal(result.outputUri, original.outputUri);
      assert.equal(original.output.length, 100000);
    }
    const catalog = await serializeToolResult({ status: 'completed', actions: Array.from({ length: 100 }, (_, id) => ({ id, description: 'x'.repeat(100) })) }, { tokenBudget: 700, countTokens: async (text) => text.length }, token);
    assert.ok(catalog.length <= 700);
    assert.ok(JSON.parse(catalog).actions.length < 100);
    for (const budget of [0, 1, 2, 20]) {
      const tiny = await serializeToolResult(original, { tokenBudget: budget, countTokens: async (text) => text.length }, token);
      assert.ok(tiny.length <= budget);
      if (tiny) JSON.parse(tiny);
    }
  });
});
