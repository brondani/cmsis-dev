const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const bundledWorkflow = require('yaml').parse(require('node:fs').readFileSync(
  path.join(__dirname, '..', '.cmsis-dev', 'workflows', 'transcribe-audio.yml'), 'utf8'
));

class CancellationError extends Error {}

function tokenSource() {
  const listeners = new Set();
  const source = {
    disposed: false,
    token: {
      isCancellationRequested: false,
      onCancellationRequested(listener) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      }
    },
    cancel() {
      if (source.token.isCancellationRequested) return;
      source.token.isCancellationRequested = true;
      for (const listener of [...listeners]) listener();
    },
    dispose() { source.disposed = true; listeners.clear(); },
    get listenerCount() { return listeners.size; }
  };
  return source;
}

async function withWorkflow(options, run) {
  const caller = tokenSource();
  const progress = tokenSource();
  const sources = [];
  const files = new Map();
  const calls = [];
  const pending = new Set();
  const uri = (fsPath) => ({ scheme: 'file', fsPath });
  const audio = uri(path.join(__dirname, 'recording.mp3'));
  const runs = uri(path.join(__dirname, 'mock-audio-runs'));
  const transient = path.join(__dirname, 'mock-audio-media');
  const state = { caller, progress, sources, files, calls, pending, uri, runs, transient, prompts: [] };
  if (options.preCancel) caller.cancel();
  const requestText = async (prompt, token) => {
    calls.push('summary');
    state.prompts.push(prompt);
    assert.equal(token, state.linkedToken);
    if (options.summaryError) throw options.summaryError;
    if (options.cancelSummary) caller.cancel();
    return 'Summary';
  };
  const vscode = {
    CancellationError,
    CancellationTokenSource: class {
      constructor() { const source = tokenSource(); sources.push(source); return source; }
    },
    Uri: { file: uri },
    ProgressLocation: { Notification: 1 },
    commands: { executeCommand: async (command) => {
      calls.push(command);
      if (options.cancelAfterSave && command === 'cmsisDev.refreshRuns') caller.cancel();
    } },
    workspace: {
      workspaceFolders: [{ uri: uri(__dirname), name: 'workspace' }],
      getWorkspaceFolder: () => undefined,
      findFiles: async (_glob, _exclude, _max, token) => {
        calls.push('find');
        state.linkedToken = token;
        if (options.cancelFind) caller.cancel();
        return [audio];
      },
      openTextDocument: async (file) => { calls.push('open'); return file; }
    },
    window: {
      showWarningMessage: async () => { calls.push('warning'); },
      showInformationMessage: (message) => { calls.push(message); },
      showQuickPick: async (_items, _options, token) => {
        calls.push('picker');
        assert.equal(token, state.linkedToken);
        if (options.cancelPicker) caller.cancel();
        return { uri: audio };
      },
      withProgress: async (_options, callback) => {
        if (options.cancelBeforeProgress) progress.cancel();
        return callback({ report: ({ message }) => {
          if (options.cancelBeforeSave && message === 'Saving run...') caller.cancel();
        } }, progress.token);
      },
      showTextDocument: async () => { calls.push('show'); }
    }
  };
  const mocks = {
    vscode,
    '../secrets': { getLanguageModelProviderApiKey: async () => { calls.push('key'); return 'key'; } },
    '../actionConversation': { ACTIVE_CHAT_LABEL: 'Active Chat' },
    '../languageModelProvider': { getConfiguredLanguageModelProviderBaseUrl: () => 'https://example.invalid' },
    './mediaTools': { ensureMediaTools: async (_storage, token) => {
      calls.push('tools');
      assert.equal(token, state.linkedToken);
      if (options.toolsError) throw options.toolsError;
      return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
    } },
    '../workflowConfig': {
      loadWorkflowDefinitions: async () => [{ ...bundledWorkflow, ...options.workflow }],
      resolveWorkflowRunsDirUri: async () => {
        calls.push('runs');
        if (options.cancelResolveRuns) caller.cancel();
        return runs;
      }
    },
    '../runRetention': {
      beginRunWrite: (file) => pending.add(file),
      finishRunWrite: (file) => pending.delete(file),
      pruneSavedRuns: async () => {
        calls.push('prune');
        if (options.pruneError) throw options.pruneError;
        if (options.cancelPrune) caller.cancel();
      }
    },
    'node:fs': { createReadStream: () => Readable.from([Buffer.from('audio')]) },
    'node:fs/promises': {
      mkdtemp: async () => { calls.push('media'); return transient; },
      stat: async () => ({ size: 5 }),
      mkdir: async () => { calls.push('mkdir'); },
      writeFile: async (file, content) => {
        files.set(file, content);
        calls.push(file.endsWith('.meta.json') ? 'metadata' : 'markdown');
        if (options.cancelMarkdown && !file.endsWith('.meta.json')) caller.cancel();
        if (options.metadataError && file.endsWith('.meta.json')) throw options.metadataError;
      },
      rm: async (file) => { calls.push(`remove:${file}`); files.delete(file); }
    },
    'node:child_process': { spawn: (command) => {
      calls.push(command);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { calls.push('kill'); child.emit('close', null); };
      process.nextTick(() => {
        if (options.cancelProbe && command === 'ffprobe') { progress.cancel(); return; }
        if (command === 'ffprobe') child.stdout.emit('data', Buffer.from('2'));
        child.emit('close', 0);
      });
      return child;
    } },
    'node:https': { request: () => {
      calls.push('request');
      const request = new Writable({ write(_chunk, _encoding, done) { done(); } });
      request.on('finish', () => {
        const response = Readable.from([Buffer.from(JSON.stringify({ text: options.transcript ?? 'Transcript' }))]);
        response.statusCode = 200;
        request.emit('response', response);
      });
      return request;
    } }
  };
  const modulePath = require.resolve('../out/workflows/audioTranscription');
  const originalLoad = Module._load;
  delete require.cache[modulePath];
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const { runAudioTranscription } = require(modulePath);
    await run((storage, token, options) => runAudioTranscription(storage, token, { requestText, ...options }), state);
    assert.equal(caller.listenerCount, 0, 'caller subscription disposed');
    assert.equal(progress.listenerCount, 0, 'progress subscription disposed');
    assert.equal(sources.length, 1);
    assert.equal(sources[0].disposed, true, 'linked source disposed');
    assert.equal(sources[0].listenerCount, 0);
    assert.equal(pending.size, 0, 'run write tracking released');
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }
}

for (const [name, options, absent] of [
  ['pre-cancelled caller performs no work', { preCancel: true }, 'key'],
  ['cancellation after discovery prevents picker', { cancelFind: true }, 'picker'],
  ['cancellation after picker prevents model lookup', { cancelPicker: true }, 'model'],
  ['pre-cancelled progress prevents media processing', { cancelBeforeProgress: true }, 'media'],
  ['progress cancellation stops media and prevents requests', { cancelProbe: true }, 'request'],
  ['caller cancellation after summary prevents save', { cancelSummary: true }, 'runs'],
  ['cancellation from save progress prevents save', { cancelBeforeSave: true }, 'runs'],
  ['cancellation resolving runs prevents directory creation', { cancelResolveRuns: true }, 'mkdir']
]) {
  test(name, async () => withWorkflow(options, async (run, state) => {
    assert.equal(await run('storage', state.caller.token), undefined);
    assert.equal(state.calls.includes(absent), false);
    assert.equal(state.files.size, 0);
    if (options.cancelProbe) {
      assert.ok(state.calls.includes('kill'));
      assert.ok(state.calls.includes(`remove:${state.transient}`));
    }
  }));
}

for (const stage of ['toolsError', 'summaryError', 'metadataError', 'pruneError']) {
  test(`${stage} propagates instead of reporting cancellation`, async () => {
    const error = new Error(`${stage} failed`);
    await withWorkflow({ [stage]: error }, async (run, state) => {
      await assert.rejects(run('storage', state.caller.token), (actual) => actual === error);
      assert.equal(state.calls.includes('Audio transcription canceled.'), false);
      assert.equal(state.files.size, 0);
      if (stage !== 'toolsError') assert.ok(state.calls.includes(`remove:${state.transient}`));
    });
  });
}

for (const option of ['cancelMarkdown', 'cancelPrune']) {
  test(`${option} removes persisted run files`, async () => withWorkflow({ [option]: true }, async (run, state) => {
    assert.equal(await run('storage', state.caller.token), undefined);
    assert.equal(state.files.size, 0);
    assert.ok(state.calls.includes('markdown'));
    if (option === 'cancelMarkdown') assert.equal(state.calls.includes('metadata'), false);
    assert.equal(state.calls.includes('open'), false);
  }));
}

test('provider error codes and causes remain useful to the caller', async () => {
  const cause = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
  const error = new Error('request failed', { cause });
  await withWorkflow({ toolsError: error }, async (run, state) => {
    await assert.rejects(run('storage', state.caller.token), (actual) => {
      assert.equal(actual.message, 'request failed (ECONNREFUSED: connection refused)');
      assert.equal(actual.cause, error);
      return true;
    });
  });
});

test('successful run persists both files and releases cancellation resources', async () => withWorkflow({}, async (run, state) => {
  const output = await run('storage', state.caller.token);
  assert.equal(state.files.size, 2);
  assert.match(path.basename(output.outputFile.fsPath), /^transcribe-audio-\d{8}_\d{6}Z-/);
  const metadata = JSON.parse(state.files.get(`${output.outputFile.fsPath}.meta.json`));
  assert.equal(metadata.workflowId, 'transcribe-audio');
  assert.equal(metadata.workflowTitle, 'Transcribe Audio');
  assert.equal(metadata.summaryModel, 'Active Chat');
  assert.match(state.files.get(output.outputFile.fsPath), /## Executive Summary\n\nSummary/);
  assert.ok(state.calls.includes('cmsisDev.refreshRuns'));
  assert.equal(output.summary, 'Summary');
  assert.ok(state.calls.includes(`remove:${state.transient}`));
}));


test('native transcription preserves configured title without opening UI or misreporting post-save cancellation', async () => {
  await withWorkflow({ cancelAfterSave: true }, async (run, state) => {
    const output = await run('storage', state.caller.token, { workflowTitle: 'Workspace recording' });
    assert.ok(output);
    const metadata = JSON.parse(state.files.get(`${output.outputFile.fsPath}.meta.json`));
    assert.equal(metadata.workflowId, 'transcribe-audio');
    assert.equal(metadata.workflowTitle, 'Workspace recording');
    assert.equal(state.files.size, 2);
    assert.equal(state.caller.token.isCancellationRequested, true);
    assert.ok(state.calls.includes('cmsisDev.refreshRuns'));
    assert.equal(state.calls.includes('open'), false);
    assert.equal(state.calls.includes('show'), false);
    assert.equal(state.calls.includes('Audio transcription canceled.'), false);
  });
});

test('bundled YAML supplies the complete executive-summary prompt', async () => withWorkflow({}, async (run, state) => {
  const output = await run('storage');
  const transcript = '**[00:00:00] Speaker:** Transcript';
  assert.deepEqual(state.prompts, [require('../out/workflowCore').renderPromptTemplate(bundledWorkflow.promptTemplate, {
    transcript, sectionSummaries: ''
  })]);
  const report = state.files.get(output.outputFile.fsPath);
  assert.match(report, /## Recording and Transcription Usage/);
  assert.ok(report.includes(`## Diarized Transcript\n\n${transcript}`));
}));

test('configured YAML prompt controls both section generation and chronological combination', async () => {
  const promptTemplate = 'Workspace report guidance\nSource: {{transcript}}\nSections: {{sectionSummaries}}';
  const transcript = 'Distinct transcript detail. '.repeat(1000);
  await withWorkflow({ transcript, workflow: { promptTemplate, title: 'Workspace report' } }, async (run, state) => {
    const output = await run('storage');
    assert.ok(state.prompts.length > 2);
    const sectionPrompts = state.prompts.slice(0, -1);
    assert.ok(sectionPrompts.every((prompt) => prompt.startsWith('Workspace report guidance\nSource: ') && prompt.endsWith('\nSections: ')));
    assert.equal(sectionPrompts.map((prompt) => prompt.slice('Workspace report guidance\nSource: '.length, -'\nSections: '.length)).join('').replace(/\s/g, ''),
      `**[00:00:00] Speaker:** ${transcript.trim()}`.replace(/\s/g, ''));
    assert.equal(state.prompts.at(-1), `Workspace report guidance\nSource: \nSections: ${sectionPrompts.map((_, index) => `Section ${index + 1}:\nSummary`).join('\n\n')}`);
    assert.ok(state.prompts.every((prompt) => !prompt.includes('{{')));
    assert.equal(JSON.parse(state.files.get(`${output.outputFile.fsPath}.meta.json`)).workflowTitle, 'Workspace report');
  });
});

test('missing summary template fails before media processing', async () => withWorkflow({ workflow: { promptTemplate: ' ' } }, async (run, state) => {
  await assert.rejects(run('storage'), /Missing promptTemplate.*transcribe-audio/);
  assert.equal(state.calls.includes('key'), false);
  assert.equal(state.calls.includes('request'), false);
  assert.equal(state.files.size, 0);
}));

test('caller token remains optional', async () => withWorkflow({}, async (run, state) => {
  assert.ok(await run('storage'));
  assert.equal(state.files.size, 2);
}));
