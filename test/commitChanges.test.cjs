const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const { createChangedGitRepo, run } = require('../scripts/smoke-utils');

async function withAction(callback) {
  const root = createChangedGitRepo('cmsis-dev-commit-ui-');
  const outputDir = path.join(root, '.cmsis-dev', 'runs');
  const modulePath = require.resolve('../out/workflows/commitChanges');
  const originalLoad = Module._load;
  const state = { prompts: [], confirmations: [], generations: 0, selection: undefined, subject: 'Update documentation', confirm: true, token: { isCancellationRequested: false }, trusted: true };
  const uri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => fsPath });
  const mocks = {
    vscode: {
      get workspace() { return { isTrusted: state.trusted, workspaceFolders: [{ uri: uri(state.workspaceRoot || root) }] }; },
      CancellationError: class extends Error {}, Uri: { file: uri },
      commands: { executeCommand: async () => { if (state.cancelAfterCommit) state.token.isCancellationRequested = true; } },
      window: {
        showQuickPick: async (items, options) => {
          state.selectionItems = items;
          if (state.onSelection) await state.onSelection();
          if (state.cancelSelection) return undefined;
          return items.filter((item) => state.selection ? state.selection.includes(item.candidate.path) : item.picked);
        },
        showInputBox: async () => { if (state.onSubject) await state.onSubject(); return state.cancelMessage ? undefined : state.subject; },
        showWarningMessage: async (...args) => { state.confirmations.push(args); if (state.onConfirmation) await state.onConfirmation(); return state.confirm ? 'Commit Changes' : undefined; }
      }
    },
    '../github': { resolveGitReposFromWorkspace: async () => [{ rootPath: root, workspaceFolderName: 'fixture' }] },
    '../reviewedCommit': {
      describeReviewedSelection: async () => 'Reviewed staged diff',
      commitReviewedSelection: async (selection, subject, beforeWrite) => {
        beforeWrite();
        if (state.failAfterWrites) {
          state.token.isCancellationRequested = true;
          throw new Error('Commit failed: deliberate reviewed hook error');
        }
        run('git', ['commit', '-m', subject], { cwd: root });
        state.token.isCancellationRequested = true;
        return { hash: run('git', ['rev-parse', 'HEAD'], { cwd: root }).trim(), branch: selection.branch };
      }
    },
    '../workflowConfig': { resolveWorkflowRunsDirUri: async () => uri(outputDir) },
    'node:fs/promises': { ...fs, writeFile: async (file, ...args) => {
      if (state.failReceipt && file.endsWith('.meta.json')) throw new Error('deliberate receipt error');
      return fs.writeFile(file, ...args);
    } },
    '../runRetention': { beginRunWrite() {}, finishRunWrite() {}, pruneSavedRuns: async () => {} },
    '../commitChangesCore': new Proxy(require('../out/commitChangesCore'), {
      get(target, property) {
        if (property === 'commitApprovedChanges' && state.failAfterWrites) return async (...args) => {
          args[5]();
          state.token.isCancellationRequested = true;
          throw new Error('Commit failed: deliberate hook error');
        };
        return target[property];
      }
    }),
    './promptWorkflow': { generateWithLanguageModel: async (prompt) => {
      state.prompts.push(prompt); state.generations++;
      if (state.onGeneration) await state.onGeneration();
      return { content: state.messageOnly ? 'Update documentation' : state.generations % 2 ? (state.proposal || '{"files":["README.md"]}') : 'Update documentation', modelName: 'Test model', agentName: 'VS Code Chat', metrics: {} };
    } }
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === require.resolve('../out/reviewChanges') && request === 'vscode') return mocks.vscode;
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try {
    await callback(require(modulePath), state, root, (args) => run('git', args, { cwd: root }), outputDir);
  } finally {
    Module._load = originalLoad; delete require.cache[modulePath];
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('AI selection can be changed, message uses approved files only, confirmation precedes persistent local commit', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    await fs.writeFile(path.join(root, 'new.txt'), 'new selected contents\n');
    state.selection = ['new.txt']; state.cancelAfterCommit = true;
    state.onConfirmation = async () => assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
    const result = await runCommitChanges(outputDir, { cancellationToken: state.token });
    assert.equal(result.status, 'completed'); assert.equal(result.model, 'Test model');
    assert.equal(state.generations, 2);
    assert.equal(state.selectionItems.find((item) => item.candidate.path === 'README.md').picked, true);
    assert.match(state.prompts[0], /README.md/); assert.match(state.prompts[0], /new selected contents/);
    assert.match(state.prompts[1], /new selected contents/); assert.doesNotMatch(state.prompts[1], /Changed content/);
    assert.match(state.confirmations[0][1].detail, /new.txt/);
    assert.match(state.confirmations[0][1].detail, /Update documentation/);
    assert.match(state.confirmations[0][0], /main/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '2');
    assert.equal(git(['diff', '--name-only']).trim(), 'README.md');
    assert.equal(git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).trim(), 'new.txt');
    assert.match(await fs.readFile(result.outputUri, 'utf8'), /Committed locally/);
    const metadata = JSON.parse(await fs.readFile(`${result.outputUri}.meta.json`, 'utf8'));
    assert.equal(metadata.commit.hash, git(['rev-parse', 'HEAD']).trim());
    assert.deepEqual(metadata.commit.files, ['new.txt']);
  });
});

test('reviewed commit saves a receipt and remains completed after post-write cancellation', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    git(['add', 'README.md']);
    state.messageOnly = true;
    const selection = { rootPath: root, branch: 'main', head: git(['rev-parse', 'HEAD']).trim(), files: ['README.md'], index: git(['ls-files', '--stage', '-z', '--', 'README.md']) };
    const result = await runCommitChanges(outputDir, { reviewedSelection: selection, cancellationToken: state.token });
    assert.equal(result.status, 'completed');
    assert.equal(state.generations, 1);
    assert.match(state.prompts[0], /Reviewed staged diff/);
    assert.match(state.confirmations[0][1].detail, /reviewed staged contents/);
    assert.match(await fs.readFile(result.outputUri, 'utf8'), /Reviewed staged contents committed locally/);
    const metadata = JSON.parse(await fs.readFile(`${result.outputUri}.meta.json`, 'utf8'));
    assert.equal(metadata.commit.hash, git(['rev-parse', 'HEAD']).trim());
    assert.deepEqual(metadata.commit.files, ['README.md']);
  });
});

test('reviewed commit receipt failures still report the successful persistent commit', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    git(['add', 'README.md']);
    state.messageOnly = true; state.failReceipt = true;
    const selection = { rootPath: root, branch: 'main', head: git(['rev-parse', 'HEAD']).trim(), files: ['README.md'], index: git(['ls-files', '--stage', '-z', '--', 'README.md']) };
    const result = await runCommitChanges(outputDir, { reviewedSelection: selection, cancellationToken: state.token });
    assert.equal(result.status, 'completed');
    assert.match(result.message, /Commit succeeded.*deliberate receipt error/);
    assert.match(result.message, new RegExp(git(['rev-parse', 'HEAD']).trim()));
    assert.equal(result.outputUri, undefined);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '2');
  });
});

test('reviewed post-write errors remain failures even if cancellation is requested', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    git(['add', 'README.md']);
    state.messageOnly = true; state.failAfterWrites = true;
    const selection = { rootPath: root, branch: 'main', head: git(['rev-parse', 'HEAD']).trim(), files: ['README.md'], index: git(['ls-files', '--stage', '-z', '--', 'README.md']) };
    const result = await runCommitChanges(outputDir, { reviewedSelection: selection, cancellationToken: state.token });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /deliberate reviewed hook error/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});

test('provider diagnostics written during both model requests do not invalidate review or enter the commit', async () => {
  for (const nestedWorkspace of [false, true]) {
    await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
      state.workspaceRoot = nestedWorkspace ? path.join(root, 'workspace') : root;
      const diagnostics = path.join(state.workspaceRoot, '.cmsis-dev', 'chat-diagnostics');
      await fs.mkdir(path.join(diagnostics, 'requests'), { recursive: true });
      await fs.writeFile(path.join(diagnostics, 'conversations.json'), '{}');
      state.onGeneration = async () => {
        await fs.writeFile(path.join(diagnostics, 'conversations.json'), JSON.stringify({ requests: state.generations }));
        await fs.writeFile(path.join(diagnostics, 'requests', `${state.generations}.json`), 'private diagnostic fixture');
      };
      const result = await runCommitChanges(outputDir, {});
      assert.equal(result.status, 'completed');
      assert.equal(state.generations, 2);
      assert.ok(state.selectionItems.every((item) => !item.candidate.path.includes('chat-diagnostics')));
      assert.ok(state.prompts.every((prompt) => !prompt.includes('private diagnostic fixture') && !prompt.includes('conversations.json')));
      assert.equal(git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).trim(), 'README.md');
    });
  }
});

test('declining selection, message or final confirmation never stages or commits', async () => {
  for (const mode of ['selection', 'message', 'confirmation']) {
    await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
      if (mode === 'selection') state.cancelSelection = true;
      if (mode === 'message') state.cancelMessage = true;
      if (mode === 'confirmation') state.confirm = false;
      const result = await runCommitChanges(outputDir, { cancellationToken: state.token });
      assert.equal(result.status, 'cancelled', mode);
      assert.equal(git(['diff', '--cached', '--name-only']), '');
      assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
    });
  }
});

test('changed files during final confirmation, unsafe proposal and untrusted workspace cannot commit', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    state.onConfirmation = () => fs.appendFile(path.join(root, 'README.md'), 'raced\n');
    await assert.rejects(runCommitChanges(outputDir, {}), /changed during review/);
    assert.equal(git(['diff', '--cached', '--name-only']), '');
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    state.proposal = '{"files":["../outside"]}';
    await assert.rejects(runCommitChanges(outputDir, {}), /unknown file paths/);
    assert.equal(state.confirmations.length, 0);
    state.trusted = false;
    await assert.rejects(runCommitChanges(outputDir, {}), /Trust this workspace/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});

test('cancellation during a failed Git operation reports failure rather than hiding it as cancellation', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    state.failAfterWrites = true;
    const result = await runCommitChanges(outputDir, { cancellationToken: state.token });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /deliberate hook error/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});

test('cancellation immediately before commit writes nothing; receipt failure cannot hide a successful commit', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    state.onConfirmation = async () => { state.token.isCancellationRequested = true; };
    await assert.rejects(runCommitChanges(outputDir, { cancellationToken: state.token }));
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
    assert.equal(git(['diff', '--cached', '--name-only']), '');
  });
  await withAction(async ({ runCommitChanges }, state, root, git, outputDir) => {
    state.onConfirmation = async () => {
      await fs.mkdir(path.dirname(outputDir), { recursive: true });
      await fs.writeFile(outputDir, 'block receipt directory');
    };
    const result = await runCommitChanges(outputDir, {});
    assert.equal(result.status, 'completed'); assert.match(result.message, /saved receipt could not be written/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '2');
    assert.equal(result.outputUri, undefined);
    assert.match(result.output, /Commit: [0-9a-f]+/);
  });
});

test('Review Changes cannot stage files while Commit Changes is awaiting selection in the same checkout', async () => {
  await withAction(async ({ runCommitChanges }, state, root, git) => {
    const { prepareStagedReview } = require('../out/reviewChanges');
    const review = () => prepareStagedReview({ rootPath: root, workspaceFolderName: 'fixture' }, {}, []);
    state.onSelection = async () => {
      await assert.rejects(review(), /Commit Changes is already running/);
      assert.equal(git(['diff', '--cached', '--name-only']).trim(), '');
    };
    state.cancelSelection = true;
    assert.equal((await runCommitChanges(root, {})).status, 'cancelled');
    assert.ok(await review());
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'README.md');
  });
});
