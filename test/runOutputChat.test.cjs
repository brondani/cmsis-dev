const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function withChat(run) {
  const state = { plan: '# Implementation plan\n\n1. Fix the driver.\n2. Run its tests.', calls: [] };
  const modulePath = require.resolve('../out/runOutputChat');
  const actionChatPath = require.resolve('../out/actionChat');
  const paths = [modulePath, actionChatPath, require.resolve('../out/actionConversation')];
  const vscode = {
    workspace: {
      openTextDocument: async (uri) => {
        state.calls.push(['read', uri]);
        if (state.readError) throw state.readError;
        return { getText: () => state.plan, isDirty: state.dirty };
      }
    },
    commands: {
      executeCommand: async (...args) => {
        state.calls.push(['command', ...args]);
        if (state.chatError) throw state.chatError;
      }
    },
    window: {
      showInformationMessage: (message) => state.calls.push(['info', message]),
      showWarningMessage: (message) => state.calls.push(['warning', message]),
      showErrorMessage: (message) => state.calls.push(['error', message])
    }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (paths.includes(parent?.filename) && request === 'vscode') return vscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  for (const file of paths) delete require.cache[file];
  const chat = require(actionChatPath);
  state.readHandoff = (query) => chat.readChatHandoff(
    JSON.parse(query.match(/ with (\{[^\n]*?\})\./)[1]).requestId, async () => true
  );
  try { await run(require(modulePath), state); }
  finally {
    chat.clearPendingActionLaunches();
    Module._load = originalLoad;
    for (const file of paths) delete require.cache[file];
  }
}

const planUri = { scheme: 'file', fsPath: path.join(os.tmpdir(), 'generated plan.md') };

test('Execute sends a short visible message and provides the current plan through the tool', async () => {
  await withChat(async ({ executeRunOutputInChat }, state) => {
    state.dirty = true;
    state.plan += '\nUnsaved step';
    await executeRunOutputInChat(planUri);
    assert.equal(state.calls.length, 2);
    assert.deepEqual(state.calls[0], ['read', planUri]);
    const [kind, command, options] = state.calls[1];
    assert.equal(kind, 'command');
    assert.equal(command, 'workbench.action.chat.open');
    assert.equal(options.mode, undefined);
    assert.equal(options.preserveInput, true);
    assert.equal(options.isPartialQuery, false, 'submit immediately instead of prefilling input');
    assert.equal(options.attachFiles, undefined);
    assert.ok(!options.query.includes(state.plan));
    assert.match(options.query, /^Execute the saved implementation plan/);
    assert.doesNotMatch(options.query, /Unsaved step|Implementation plan\n/);
    assert.equal(options.query.includes('\n'), false);
    assert.equal(options.modelSelector, undefined, 'preserve the Chat-selected model');
    assert.doesNotMatch(options.query, /@cmsisdev|#cmsisDevActions/);
    const snapshot = state.plan;
    state.plan = 'Later edit';
    const { context } = await state.readHandoff(options.query);
    assert.ok(context.endsWith(snapshot));
    assert.match(context, /Do not just summarize/);
    assert.match(context, /normal tool approval requirements/);
    assert.match(context, /Do not commit, push, or publish/);
    await assert.rejects(state.readHandoff(options.query), /already used/);
  });
});

test('rebase handoff includes the receipt and preserves the draft, mode, and recovery safeguards', async () => {
  await withChat(async ({ continueRebaseInChat }, state) => {
    await continueRebaseInChat(planUri, 'repository', 'receipt content');
    assert.deepEqual(state.calls[0], ['read', planUri]);
    const options = state.calls[1][2];
    assert.equal(options.attachFiles, undefined);
    assert.equal(options.mode, undefined);
    assert.equal(options.preserveInput, true);
    assert.ok(!options.query.includes(state.plan));
    assert.equal(options.isPartialQuery, false);
    const { context } = await state.readHandoff(options.query);
    assert.match(context, /ours means upstream/);
    assert.match(context, /normal tool approvals/);
    assert.match(context, /ask the user/);
    assert.match(context, /Never skip commits/);
    assert.match(context, /During stash restoration ours means the rebased branch/);
    assert.match(context, /do not run rebase --continue or commit uncommitted stash work/);
    assert.match(context, /Never apply it twice or retry over partially restored files/);
    assert.ok(context.endsWith(state.plan));
    assert.ok(!context.includes('receipt content'));
    state.calls.length = 0;
    await continueRebaseInChat(undefined, 'repository', 'receipt content');
    assert.match((await state.readHandoff(state.calls[0][2].query)).context, /receipt content/);
  });
});

test('rebase Chat failure propagates once and discards the handoff', async () => {
  await withChat(async ({ continueRebaseInChat }, state) => {
    state.chatError = new Error('Chat unavailable');
    await assert.rejects(continueRebaseInChat(undefined, 'repository', 'x'.repeat(100000)), /Chat unavailable/);
    assert.equal(state.calls.length, 1);
    assert.ok(state.calls[0][2].query.length < 450);
    await assert.rejects(state.readHandoff(state.calls[0][2].query), /invalid/);
  });
});

test('missing, non-file, and empty plans do not submit a request', async () => {
  await withChat(async ({ executeRunOutputInChat, fixRunOutputInChat }, state) => {
    await executeRunOutputInChat();
    await executeRunOutputInChat({ scheme: 'untitled' });
    assert.deepEqual(state.calls.map(([kind]) => kind), ['warning', 'warning']);
    state.calls.length = 0;
    state.plan = ' \n\t';
    await executeRunOutputInChat(planUri);
    assert.deepEqual(state.calls.map(([kind]) => kind), ['read', 'warning']);
    assert.match(state.calls[1][1], /empty/);

    state.calls.length = 0;
    await fixRunOutputInChat();
    await fixRunOutputInChat({ scheme: 'untitled' });
    await fixRunOutputInChat(planUri);
    assert.deepEqual(state.calls.map(([kind]) => kind), ['warning', 'warning', 'read', 'warning']);
    state.calls.length = 0;
    state.plan = '## 1. Findings\n\nConcrete defect.';
    await fixRunOutputInChat(planUri, path.dirname(planUri.fsPath));
    assert.equal(state.calls.at(-1)[1], 'workbench.action.chat.open');
    const query = state.calls.at(-1)[2].query;
    assert.doesNotMatch(query, /Concrete defect/);
    const { context } = await state.readHandoff(query);
    assert.match(context, /Verify each actionable finding/);
    assert.ok(context.includes(`Repository recorded by CMSIS-Dev: ${JSON.stringify(path.dirname(planUri.fsPath))}`));
  });
});

test('read and Chat submission failures are reported without a focus-only fallback or retry', async () => {
  await withChat(async ({ executeRunOutputInChat }, state) => {
    state.readError = new Error('Plan was deleted');
    await executeRunOutputInChat(planUri);
    assert.deepEqual(state.calls.map(([kind]) => kind), ['read', 'error']);
    assert.match(state.calls[1][1], /Plan was deleted/);
    state.readError = undefined;
    state.calls.length = 0;
    state.chatError = new Error('Chat unavailable');
    await executeRunOutputInChat(planUri);
    assert.deepEqual(state.calls.map(([kind]) => kind), ['read', 'command', 'error']);
    assert.match(state.calls.at(-1)[1], /Chat unavailable/);
  });
});

test('only plans expose Execute and each menu has one command', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-dev-execute-chat-'));
  const modulePath = require.resolve('../out/runsProvider');
  const originalLoad = Module._load;
  const uri = (fsPath) => ({ fsPath, scheme: 'file' });
  const vscode = {
    TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0 },
    ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    EventEmitter: class { event = () => {}; fire() {} },
    Uri: { file: uri }
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === 'vscode') return vscode;
      if (request === './workflowConfig') return { resolveWorkflowRunsDirUri: async () => uri(directory) };
      if (request === './workflows/promptWorkflow') return { getOutputFollowUpStateForUri: async (uri) => ({
        canFixInChat: ['review-changes.md', 'explain-ci-failure.md'].includes(path.basename(uri.fsPath)), canExecuteInChat: path.basename(uri.fsPath) === 'plan-next-steps.md'
      }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try {
    for (const [workflowId, extra] of [
      ['plan-next-steps', {}],
      ['review-changes', {}],
      ['explain-ci-failure', {}],
      ['transcribe-audio', {}],
      ['create-demo', {}],
      ['explain-issue', { issueContext: { owner: 'org', repo: 'repo', issue: { number: 42 } } }],
      ['commit-changes', { commit: { hash: 'a'.repeat(40), rootPath: '/repo' } }]
    ]) {
      const file = path.join(directory, `${workflowId}.md`);
      await fs.writeFile(file, '# Generated output');
      await fs.writeFile(`${file}.meta.json`, JSON.stringify({ workflowId, ...extra }));
    }
    const { RunsProvider } = require(modulePath);
    const provider = new RunsProvider();
    const outputs = await provider.getChildren();
    for (const output of outputs) {
      assert.equal(output.contextValue.split('.').includes('canExecute'), output.label === 'plan-next-steps.md');
      assert.ok(!output.contextValue.includes('canAttachToChat'));
      assert.ok(output.iconPath?.color?.id);
    }
    assert.ok(outputs.find((item) => item.label === 'review-changes.md').contextValue.includes('canPlanNextSteps'));
    assert.ok(outputs.find((item) => item.label === 'explain-issue.md').contextValue.includes('canStartWork'));
    const commitItem = outputs.find((item) => item.label === 'commit-changes.md');
    assert.ok(commitItem.contextValue.includes('canCreatePr'));
    assert.ok(commitItem.contextValue.includes('canReviewCommit'));
    assert.equal( outputs.find((item) => item.label === 'transcribe-audio.md').iconPath.color.id, 'charts.purple');
    assert.equal(outputs.find((item) => item.label === 'create-demo.md').iconPath.id, 'device-camera-video');
    const demoVideo = path.join(directory, 'create-demo.md.demo.webm');
    const canOpenDemoVideo = (item) => item.contextValue.split('.').includes('canOpenDemoVideo');
    assert.ok(!outputs.some(canOpenDemoVideo));
    await fs.writeFile(demoVideo, 'WebM fixture');
    await fs.writeFile(path.join(directory, 'transcribe-audio.md.demo.webm'), 'unrelated WebM fixture');
    await provider.refresh();
    assert.deepEqual((await provider.getChildren()).filter(canOpenDemoVideo).map((item) => item.label), ['create-demo.md']);
    await fs.rm(demoVideo);
    await provider.refresh();
    assert.ok(!(await provider.getChildren()).some(canOpenDemoVideo));
    const manifest = require('../package.json');
    assert.equal(manifest.contributes.commands.find((item) => item.command === 'cmsisDev.renderDemoVideo').icon, '$(record)');
    const demoVideoMenus = manifest.contributes.menus['view/item/context'].filter((item) => item.command === 'cmsisDev.openDemoVideo');
    assert.equal(demoVideoMenus.length, 2);
    assert.ok(demoVideoMenus.every((item) => item.when.includes('canOpenDemoVideo')));
    const id = 'cmsisDev.executeRunOutput';
    const command = manifest.contributes.commands.find((item) => item.command === id);
    assert.equal(command.title, 'CMSIS-Dev: Execute');
    assert.ok(!manifest.contributes.commands.some((item) => /Attach to Chat/.test(item.title)));
    for (const [menu, group] of [['commandPalette'], ['editor/title', 'navigation@6'], ['view/item/context', 'inline@6'], ['view/item/context', '2_cmsisDev@6']]) {
      const entries = manifest.contributes.menus[menu].filter((item) => item.group === group && item.command.startsWith(id));
      assert.equal(entries.length, 1);
      assert.match(entries[0].when, /canExecute/);
    }
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    await fs.rm(directory, { recursive: true, force: true });
  }
});
