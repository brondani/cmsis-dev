const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

async function withService(run) {
  const workflow = { id: 'custom', title: 'Custom', description: 'Custom action', type: 'prompt', inputs: [{ id: 'text', label: 'Text', required: true }], promptTemplate: '{{text}}' };
  const state = { workflows: [workflow], calls: [], execution: {
    output: 'Generated', outputFile: { toString: () => 'file:///run.md' }, metadata: {
      modelName: 'Actual model', followUps: ['openReasoning', 'commitChanges']
    }
  } };
  state.workflows.push({ id: 'explain-issue', title: 'Explain issue', description: 'Explain issue', type: 'prompt', inputs: [{ id: 'issue', label: 'Issue', type: 'github-issue-context', required: true }], promptTemplate: '{{issue_title}}' });
  const modulePath = require.resolve('../out/actionsService');
  const originalLoad = Module._load;
  const mocks = {
    vscode: {
      CancellationError: class extends Error {}, ProgressLocation: { Notification: 1 }, Uri: { parse: (uri) => uri },
      env: { clipboard: { writeText: async (value) => state.calls.push(['clipboard', value]) } },
      commands: { executeCommand: async (...args) => state.calls.push(['command', ...args]) },
      window: {
        showInformationMessage: (message) => state.calls.push(['info', message]),
        showWarningMessage: (message) => state.calls.push(['warning', message]),
        showErrorMessage: async (message, ...choices) => {
          state.calls.push(['error', message, ...choices]);
          return state.errorChoice;
        }
      }
    },
    './workflowConfig': { loadWorkflowDefinitions: async () => state.workflows },
    './workflows/promptWorkflow': {
      runPromptWorkflow: async (...args) => { state.calls.push(['prompt', ...args]); if (state.explainError) throw state.explainError; return state.execution; },
    },
    './workflows/audioTranscription': { runAudioTranscription: async (...args) => { state.calls.push(['audio', ...args]); return state.cancelAudio ? undefined : { outputFile: { toString: () => 'file:///audio.md' }, summary: 'Executive summary' }; } },
    './workflows/createDemo': { runCreateDemo: async (...args) => { state.calls.push(['demo', ...args]); return { status: 'completed', actionId: 'create-demo', outputUri: 'file:///demo.md', storyboardUri: 'file:///demo.md.demo.json' }; } },
    './workflows/commitChanges': { runCommitChanges: async (...args) => { state.calls.push(['commit', ...args]); return { status: 'completed', actionId: 'commit-changes', output: 'Committed locally' }; } },
    './workflows/autoRebase': { runAutoRebaseAction: async (...args) => { state.calls.push(['auto-rebase', ...args]); return state.rebaseResult ?? { status: 'needs-attention', actionId: 'auto-rebase', message: 'Rebase paused' }; } },
    './workflows/startWork': { runStartWork: async (...args) => { state.calls.push(['start-work', ...args]); return { status: 'completed', actionId: 'start-work', message: 'Work started', explainIssueInputs: { issue: { owner: 'o', repo: 'r', issueNumber: 1 } }, workInstructions: 'Parent issue' }; } }
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try {
    const service = require(modulePath);
    await run(service, state);
  }
  finally { Module._load = originalLoad; delete require.cache[modulePath]; }
}

test('catalog reloads effective definitions and rejects reserved-ID collisions', async () => {
  await withService(async ({ listActions }, state) => {
    assert.deepEqual((await listActions()).map((action) => action.id), ['custom', 'explain-issue', 'start-work', 'auto-rebase', 'transcribe-audio', 'create-demo', 'commit-changes']);
    state.workflows[0] = { ...state.workflows[0], title: 'Workspace override' };
    assert.equal((await listActions()).find((action) => action.id === 'custom').title, 'Workspace override');
    state.workflows.push({ ...state.workflows[0], id: 'transcribe-audio' });
    await assert.rejects(listActions(), /reserved/);
    assert.deepEqual(state.calls, []);
  });
});

test('Auto Rebase dispatches and retains pending status; its ID is reserved', async () => {
  await withService(async ({ runAction, listActions }, state) => {
    const options = { inputs: { remote: 'origin' } };
    assert.equal((await runAction('auto-rebase', 'storage', options)).status, 'needs-attention');
    assert.deepEqual(state.calls, [['auto-rebase', 'storage', options]]);
    state.workflows.push(require('../out/actionDefinitions').autoRebaseActionDefinition);
    assert.equal((await listActions()).filter((action) => action.id === 'auto-rebase').length, 1);
    state.workflows[state.workflows.length - 1] = { ...state.workflows[0], id: 'auto-rebase' };
    await assert.rejects(listActions(), /reserved/);
  });
});

test('Auto Rebase results retain the saved receipt and recovery notification', async () => {
  await withService(async ({ showActionResult }, state) => {
    await showActionResult({ status: 'needs-attention', actionId: 'auto-rebase', message: 'Rebase paused', outputUri: 'file:///receipt.md' });
    assert.ok(state.calls.some(([kind, message]) => kind === 'warning' && message === 'Rebase paused'));
    assert.ok(state.calls.some(([kind, command, uri]) =>
      kind === 'command' && command === 'cmsisDev.openRunOutputPreview' && uri === 'file:///receipt.md'));

    state.calls.length = 0;
    state.errorChoice = 'Open Receipt';
    await showActionResult({ status: 'failed', actionId: 'auto-rebase', message: 'Could not save local changes', outputUri: 'file:///receipt.md' });
    assert.deepEqual(state.calls.find(([kind]) => kind === 'error'),
      ['error', 'CMSIS-Dev Action failed: Could not save local changes', 'Open Receipt']);
    assert.ok(state.calls.some(([kind, command, uri]) =>
      kind === 'command' && command === 'cmsisDev.openRunOutputPreview' && uri === 'file:///receipt.md'));
  });
});

test('Commit Changes dispatches the interactive handler and rejects workflow ID collisions', async () => {
  await withService(async ({ runAction, listActions }, state) => {
    const options = { additionalInstructions: 'Keep related files together' };
    assert.equal((await runAction('commit-changes', 'storage', options)).output, 'Committed locally');
    assert.deepEqual(state.calls, [['commit', 'storage', options]]);
    state.workflows.push({ ...state.workflows[0], id: 'commit-changes' });
    await assert.rejects(listActions(), /reserved/);
  });
});

test('unknown Actions fail without running and successful Actions return persistence and follow-ups', async () => {
  await withService(async ({ runAction }, state) => {
    const unknown = await runAction('missing', 'storage');
    assert.equal(unknown.status, 'failed');
    assert.match(unknown.message, /Available Actions.*custom/);
    assert.equal(state.calls.length, 0);
    const unusedRun = await runAction('custom', 'storage', { presetRunOutputUri: 'unused-run' });
    assert.equal(unusedRun.status, 'failed');
    assert.match(unusedRun.message, /does not accept a saved run/);
    const options = { inputs: { text: 'Input' } };
    const result = await runAction('custom', 'storage', options);
    assert.equal(result.status, 'completed');
    assert.equal(result.model, 'Actual model');
    assert.equal(result.outputUri, 'file:///run.md');
    assert.deepEqual(result.followUps, ['openReasoning', 'commitChanges']);
    assert.equal(state.calls[0][2], options);
    assert.equal(state.calls.length, 1, 'no implicit follow-up or UI mutation');
  });
});

test('all model-backed dispatch paths use the same chat generation callback', async () => {
  await withService(async ({ runAction }, state) => {
    const requestText = async () => 'Reply from the current chat';
    for (const actionId of ['custom', 'start-work', 'auto-rebase', 'commit-changes', 'transcribe-audio', 'create-demo']) {
      state.calls.length = 0;
      await runAction(actionId, 'storage', { requestText });
      for (const [kind, ...args] of state.calls) {
        const options = kind === 'audio' || kind === 'demo' ? args[2] : args[1];
        assert.equal(options.requestText, requestText, `${actionId}: ${kind}`);
      }
    }
  });
});

test('planning is available only as a bound continuation and uses the effective workflow', async () => {
  await withService(async ({ listActions, runAction }, state) => {
    const plan = { ...state.workflows[0], id: 'plan-next-steps', title: 'Workspace plan', inputs: [{ id: 'source', label: 'Source', type: 'run-output-context' }] };
    state.workflows.push(plan);
    assert.ok(!(await listActions()).some((action) => action.id === plan.id));
    assert.match((await runAction(plan.id, 'storage')).message, /requires an eligible saved run/);
    assert.equal(state.calls.length, 0);
    assert.equal((await runAction(plan.id, 'storage', { presetRunOutputUri: 'selected-run' })).status, 'completed');
    assert.equal(state.calls[0][1].title, plan.title);
  });
});

test('Start Work runs issue explanation after its side effect and keeps completion when explanation fails or cancels', async () => {
  await withService(async ({ runAction }, state) => {
    const result = await runAction('start-work', 'storage');
    assert.equal(result.status, 'completed');
    assert.equal(result.message, 'Work started');
    assert.equal(state.calls[0][0], 'start-work');
    assert.equal(state.calls[1][0], 'prompt');
    assert.equal(state.calls[1][1].id, 'start-work');
    assert.equal(state.calls[1][1].type, 'explain-issue');
    assert.match(state.calls[1][2].additionalInstructions, /combined engineering goal[\s\S]*Parent issue/);
    assert.deepEqual(state.calls[1][2].inputs, { issue: { owner: 'o', repo: 'r', issueNumber: 1 } });

    state.calls.length = 0;
    state.explainError = new Error('Explanation failed');
    const failed = await runAction('start-work', 'storage');
    assert.equal(failed.status, 'completed');
    assert.match(failed.message, /Work started[\s\S]*Branch creation succeeded; Explain Issue failed: Explanation failed/);
    state.calls.length = 0;
    state.explainError = undefined;
    state.execution = undefined;
    const cancelled = await runAction('start-work', 'storage');
    assert.equal(cancelled.status, 'completed');
    assert.match(cancelled.message, /Work started[\s\S]*Branch creation succeeded; Explain Issue cancelled/);
    assert.equal(state.calls[0][0], 'start-work');

    state.calls.length = 0;
    const followUp = await runAction('start-work', 'storage', { skipIssueExplanation: true });
    assert.equal(followUp.message, 'Work started');
    assert.deepEqual(state.calls.map(([kind]) => kind), ['start-work']);
  });
});

test('Start Work forwards repository root and maps custom github-issue-context input IDs on Explain Issue overrides', async () => {
  await withService(async ({ runAction }, state) => {
    state.workflows[1] = {
      id: 'explain-issue',
      title: 'Explain issue',
      description: 'Custom explain',
      type: 'explain-issue',
      inputs: [{ id: 'targetIssue', label: 'Target Issue', type: 'github-issue-context', required: true }],
      promptTemplate: '{{targetIssue_title}}'
    };
    const modulePath = require.resolve('../out/actionsService');
    const originalRunStartWork = Module._load;
    Module._load = function (request, parent, isMain) {
      if (parent?.filename === modulePath && request === './workflows/startWork') {
        return {
          runStartWork: async () => ({
            status: 'completed',
            actionId: 'start-work',
            message: 'Switched to work/test.',
            explainIssueInputs: { issue: { owner: 'upstream', repo: 'project', issueNumber: 7 } },
            workInstructions: 'Upstream issue context',
            repositoryRootPath: '/workspace/fork-clone',
            workspaceFolderName: 'fork-clone'
          })
        };
      }
      return originalRunStartWork.call(this, request, parent, isMain);
    };
    try {
      const result = await runAction('start-work', 'storage');
      assert.equal(result.status, 'completed');
      const promptCall = state.calls.find(([kind]) => kind === 'prompt');
      assert.deepEqual(promptCall[2].inputs, { targetIssue: { owner: 'upstream', repo: 'project', issueNumber: 7 } });
      assert.deepEqual(promptCall[2].preferredRepository, {
        rootPath: '/workspace/fork-clone',
        workspaceFolderName: 'fork-clone'
      });
    } finally {
      Module._load = originalRunStartWork;
    }
  });
});

test('cancellation and transcription reject incompatible inputs without model execution', async () => {
  await withService(async ({ runAction }, state) => {
    assert.equal((await runAction('transcribe-audio', 'storage', { cancellationToken: { isCancellationRequested: true } })).status, 'cancelled');
    for (const options of [
      { inputs: { text: 'bad' } }, { additionalInstructions: 'Unsupported' },
      { presetRunOutputUri: 'saved-run' }, { reviewedSelection: {} }
    ]) assert.equal((await runAction('transcribe-audio', 'storage', options)).status, 'failed');
    assert.equal(state.calls.length, 0);
    const token = { isCancellationRequested: false };
    assert.equal((await runAction('transcribe-audio', 'storage', { cancellationToken: token })).outputUri, 'file:///audio.md');
    assert.deepEqual(state.calls[0], ['audio', 'storage', token, { workflowTitle: 'Transcribe Audio', requestText: undefined }]);
    state.cancelAudio = true;
    assert.equal((await runAction('transcribe-audio', 'storage')).status, 'cancelled');
    state.execution = undefined;
    assert.equal((await runAction('custom', 'storage')).status, 'cancelled');
  });
});

test('configured transcription returns its summary and saved result to Chat', async () => {
  await withService(async ({ listActions, runAction }, state) => {
    const definition = { ...require('../out/actionDefinitions').transcribeAudioActionDefinition, title: 'Workspace recording', description: 'Capture workspace media' };
    state.workflows.push(definition);
    assert.deepEqual((await listActions()).find((item) => item.id === definition.id), {
      id: definition.id, title: definition.title, description: definition.description, inputs: []
    });
    const result = await runAction(definition.id, 'storage');
    assert.equal(result.output, 'Executive summary');
    assert.equal(result.outputUri, 'file:///audio.md');
    assert.equal(state.calls.find(([kind]) => kind === 'audio')[3].workflowTitle, definition.title);
  });
});

test('an invalid override cannot prevent running a different Action', async () => {
  await withService(async ({ runAction }, state) => {
    state.workflows.push({ id: 'auto-rebase', title: 'Broken', type: 'prompt', inputs: [] });
    assert.equal((await runAction('custom', 'storage')).status, 'completed');
    const invalid = await runAction('auto-rebase', 'storage');
    assert.equal(invalid.status, 'failed');
    assert.match(invalid.message, /reserved/);
  });
});
