const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');

function git(root, ...args) {
  return cp.execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withAction(runTest, defaultBranch = 'main') {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-rebase-action-'));
  const root = path.join(temp, 'repo');
  const runs = path.join(temp, 'runs');
  await fs.mkdir(root);
  git(root, 'init', '-b', 'work');
  git(root, 'config', 'user.name', 'Action Test');
  git(root, 'config', 'user.email', 'action@example.invalid');
  await fs.writeFile(path.join(root, 'file.txt'), 'original\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'Initial');
  const remote = path.join(temp, 'remote.git');
  git(root, 'remote', 'add', 'origin', remote);
  git(temp, 'init', '--bare', remote);
  git(root, 'push', 'origin', `HEAD:refs/heads/${defaultBranch}`);
  git(temp, '--git-dir', remote, 'symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`);
  const realCore = require('../out/autoRebaseCore').runAutoRebase;
  const modulePath = require.resolve('../out/workflows/autoRebase');
  const originalLoad = Module._load;
  const uri = (fsPath) => ({ scheme: 'file', fsPath, toString: () => fsPath });
  const state = { warnings: [], handoffs: [], contexts: [], coreCalls: 0, generateCalls: 0, trusted: true,
    resolution: { resolved: false, reason: 'Intent unclear', files: [] } };
  const mocks = {
    vscode: {
      CancellationError: class extends Error {}, Uri: { file: uri, parse: uri },
      workspace: { get isTrusted() { return state.trusted; } },
      commands: { executeCommand: async () => {} },
      window: {
        showQuickPick: async (items) => { if (state.onPick) await state.onPick(); return items[0]; },
        showWarningMessage: async (message, options, ...choices) => {
          state.warnings.push({ message, options, choices });
          if (state.onWarning) await state.onWarning(message);
          return state.decline ? undefined : choices[0];
        }
      }
    },
    '../github': { resolveGitReposFromWorkspace: async () => [{ rootPath: root, workspaceFolderName: 'repo' }] },
    '../autoRebaseCore': { runAutoRebase: async (_root, remote, options) => {
      state.coreCalls++;
      state.remote = remote;
      if (state.realCore) return realCore(_root, remote, options);
      assert.equal(git(root, 'status', '--porcelain'), '', 'core receives a clean tree');
      options.beforeWrite();
      const originalHead = git(root, 'rev-parse', 'HEAD');
      if (state.conflicts) state.parsed = await options.resolveConflicts(state.conflicts, { branch: 'work', originalHead, upstreamHead: originalHead, upstreamBranch: defaultBranch, backupRef: 'refs/cmsis-dev/auto-rebase/test' });
      if (state.onCore) await state.onCore();
      if (state.coreError) throw state.coreError;
      return { status: state.pending ? 'needs-attention' : 'completed', branch: 'work', originalHead, upstreamHead: originalHead, upstreamBranch: defaultBranch,
        backupRef: 'refs/cmsis-dev/auto-rebase/test', conflicts: state.pending ? ['file.txt'] : [], reason: state.pending ? 'Intent unclear' : undefined };
    } },
    '../reviewContext': { buildRepositoryReviewContext: async (options) => { state.contexts.push(options); return state.context ?? 'Callers and tests evidence'; } },
    './startWork': { getBranchWorkContext: async () => ({ branch: 'work', issues: [{ title: 'Parent issue' }], references: [] }) },
    './promptWorkflow': { generateWithLanguageModel: async (prompt) => { state.generateCalls++; state.prompt = prompt; const resolution = state.resolutions?.shift() ?? state.resolution; return { modelName: 'Configured model', content: state.raw ?? JSON.stringify(resolution) }; } },
    '../runRetention': { beginRunWrite() {}, finishRunWrite() {}, pruneSavedRuns: async () => {} },
    '../workflowConfig': { resolveWorkflowRunsDirUri: async () => { if (state.receiptError) throw new Error('Read-only receipt storage'); return uri(state.runsDir ?? runs); } },
    '../runOutputChat': { continueRebaseInChat: async (...args) => { state.handoffs.push(args); if (state.chatError) throw new Error('Chat unavailable'); } }
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try { await runTest(require(modulePath), state, { root, runs }); }
  finally { Module._load = originalLoad; delete require.cache[modulePath]; await fs.rm(temp, { recursive: true, force: true }); }
}

const conflict = { path: 'file.txt', base: 'base\n', ours: 'upstream\n', theirs: 'replay\n', current: '<<<<<<< HEAD\nupstream\n=======\nreplay\n>>>>>>> work\n' };

test('real Auto Rebase restores local-only staged, unstaged and untracked work without Chat', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.realCore = true;
    await fs.writeFile(path.join(root, 'file.txt'), 'staged\n');
    git(root, 'add', 'file.txt');
    await fs.writeFile(path.join(root, 'file.txt'), 'unstaged\n');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'untracked\n');
    const before = git(root, 'status', '--porcelain');
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed', result.message);
    assert.equal(git(root, 'status', '--porcelain'), before);
    assert.equal(git(root, 'show', ':file.txt'), 'staged');
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).trim(), 'unstaged');
    assert.equal((await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).trim(), 'untracked');
    assert.equal(state.handoffs.length, 0);
    assert.equal(state.generateCalls, 0);
    assert.equal(state.warnings.length, 0);
  });
});

async function advanceRemote(root, content = 'remote work\n', file = 'upstream.txt', defaultBranch = 'main') {
  git(root, 'checkout', '-b', 'upstream-source', `origin/${defaultBranch}`);
  await fs.writeFile(path.join(root, file), content);
  git(root, 'add', file);
  git(root, 'commit', '-m', `Advance remote ${defaultBranch}`);
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'push', 'origin', `HEAD:refs/heads/${defaultBranch}`);
  git(root, 'checkout', 'work');
  return head;
}

test('real Auto Rebase restores a staged rename and leaves ignored files and custom run output in place', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.realCore = true;
    state.runsDir = path.join(root, 'runs [local]');
    await fs.writeFile(path.join(root, 'old.md'), 'rename me\n');
    git(root, 'add', 'old.md');
    git(root, 'commit', '-m', 'Add a file to rename');
    git(root, 'push', 'origin', 'HEAD:refs/heads/main');
    const upstream = await advanceRemote(root);
    git(root, 'config', 'core.autocrlf', 'input');
    git(root, 'config', 'core.safecrlf', 'warn');
    await fs.writeFile(path.join(root, '.git', 'info', 'exclude'), '/.cmsis-dev/\n');
    await fs.mkdir(path.join(root, '.cmsis-dev', 'chat-diagnostics'), { recursive: true });
    await fs.writeFile(path.join(root, '.cmsis-dev', 'chat-diagnostics', 'local.json'), 'ignored\n');
    await fs.mkdir(state.runsDir);
    await fs.writeFile(path.join(state.runsDir, 'earlier.md'), 'saved output\n');
    await fs.writeFile(path.join(root, 'file.txt'), 'staged\n');
    git(root, 'add', 'file.txt');
    git(root, 'mv', 'old.md', 'renamed.md');
    await fs.writeFile(path.join(root, 'file.txt'), 'unstaged\r\n');
    await fs.writeFile(path.join(root, 'note [1].md'), 'untracked\r\n');

    const result = await runAutoRebaseAction(runs, {});

    assert.equal(result.status, 'completed', result.message);
    assert.equal(git(root, 'rev-parse', 'HEAD'), upstream);
    assert.equal(git(root, 'show', ':file.txt'), 'staged');
    assert.match(git(root, 'diff', '--cached', '--name-status'), /R100\s+old\.md\s+renamed\.md/);
    assert.equal(git(root, 'show', 'refs/stash:file.txt'), 'unstaged');
    assert.equal(git(root, 'ls-tree', '-r', '--name-only', 'refs/stash^3'), 'note [1].md');
    assert.match(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), /^unstaged\r?\n$/);
    assert.match(await fs.readFile(path.join(root, 'note [1].md'), 'utf8'), /^untracked\r?\n$/);
    assert.equal(await fs.readFile(path.join(state.runsDir, 'earlier.md'), 'utf8'), 'saved output\n');
    assert.equal(await fs.readFile(path.join(root, '.cmsis-dev', 'chat-diagnostics', 'local.json'), 'utf8'), 'ignored\n');
  });
});

test('Auto Rebase identifies an untracked nested repository before stashing', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    const nested = 'docker/debian/csolution-examples';
    await fs.mkdir(path.join(root, nested), { recursive: true });
    git(root, 'init', nested);
    await fs.writeFile(path.join(root, nested, 'local.txt'), 'nested work\n');
    await fs.writeFile(path.join(root, 'file.txt'), 'parent edit\n');
    const before = git(root, 'status', '--porcelain');

    const result = await runAutoRebaseAction(runs, {});

    assert.equal(result.status, 'failed');
    assert.match(result.message, /separate Git repository at "docker\/debian\/csolution-examples"/);
    assert.match(result.message, /Move that checkout outside the parent repository/);
    assert.equal(state.coreCalls, 0);
    assert.equal(git(root, 'stash', 'list'), '');
    assert.equal(git(root, 'status', '--porcelain'), before);
  });
});

test('Auto Rebase identifies a changed tracked submodule before stashing', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    const nested = path.join(root, 'examples');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '../remote.git', 'examples');
    git(root, 'commit', '-m', 'Add examples submodule');
    git(root, 'config', 'submodule.examples.ignore', 'all');
    await fs.writeFile(path.join(nested, 'file.txt'), 'submodule edit\n');

    const result = await runAutoRebaseAction(runs, {});

    assert.equal(result.status, 'failed');
    assert.match(result.message, /cannot save changes to submodule "examples"/);
    assert.equal(state.coreCalls, 0);
    assert.equal(git(root, 'stash', 'list'), '');
    assert.equal(await fs.readFile(path.join(nested, 'file.txt'), 'utf8'), 'submodule edit\n');
  });
});

test('Auto Rebase reports the exact recovery stash if Git saves it before returning an error', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'local edit\n');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'untracked\n');
    await fs.mkdir(path.join(root, '.cmsis-dev', 'runs'), { recursive: true });
    await fs.writeFile(path.join(root, '.cmsis-dev', 'runs', 'earlier.md'), 'saved output\n');
    const result = await runAutoRebaseAction(runs, {
      onStatus: (message) => {
        if (message === 'Saving local changes') {
          writeFileSync(path.join(root, '.git', 'info', 'exclude'), '/.cmsis-dev/\n');
        }
      }
    });

    assert.equal(result.status, 'needs-attention', result.message);
    assert.match(result.message, /stopped while saving local changes/);
    assert.doesNotMatch(result.message, /gitignore/);
    assert.match(result.output, /ignored by one of your .gitignore files/);
    assert.ok(result.output.includes(`Retained stash: ${git(root, 'rev-parse', 'refs/stash')}`));
    assert.equal(state.coreCalls, 0);
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'local edit\n');
    assert.equal(await fs.readFile(path.join(root, 'scratch.txt'), 'utf8'), 'untracked\n');
  });
});

for (const defaultBranch of ['main', 'develop']) {
  test(`real Auto Rebase fast-forwards advanced ${defaultBranch} then restores local-only work without intervention`, async () => {
    await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
      state.realCore = true;
      const upstream = await advanceRemote(root, 'remote work\n', 'upstream.txt', defaultBranch);
      await fs.writeFile(path.join(root, 'file.txt'), 'staged\n');
      git(root, 'add', 'file.txt');
      await fs.writeFile(path.join(root, 'file.txt'), 'unstaged\n');
      await fs.writeFile(path.join(root, 'scratch.txt'), 'untracked\n');
      const before = git(root, 'status', '--porcelain');
      const result = await runAutoRebaseAction(runs, {});
      assert.equal(result.status, 'completed', result.message);
      assert.equal(git(root, 'rev-parse', 'HEAD'), upstream);
      assert.equal(git(root, 'status', '--porcelain'), before);
      assert.equal(git(root, 'show', ':file.txt'), 'staged');
      assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).trim(), 'unstaged');
      assert.equal((await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).trim(), 'untracked');
      assert.equal(state.warnings.length + state.handoffs.length + state.generateCalls, 0);
      assert.match(result.message, new RegExp(`Up to date with origin/${defaultBranch}\\.`));
      assert.match(result.output, new RegExp(`Fetched origin/${defaultBranch}: ${upstream}`));
      const receipts = (await fs.readdir(runs)).filter((file) => file.endsWith('.md'));
      assert.equal(receipts.length, 1);
      assert.match(await fs.readFile(path.join(runs, receipts[0]), 'utf8'), new RegExp(`Fetched origin/${defaultBranch}: ${upstream}`));
    }, defaultBranch);
  });
}

test('real Auto Rebase resolves stash conflicts autonomously after advancing main', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.realCore = true;
    await advanceRemote(root, 'upstream\n', 'file.txt');
    await fs.writeFile(path.join(root, 'file.txt'), 'local work\n');
    git(root, 'add', 'file.txt');
    state.resolution = { resolved: true, reason: 'Combine both intended changes', files: [{ path: 'file.txt', content: 'upstream\nlocal work\n', confidence: 'high', reason: 'Preserve both additions' }] };
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed', result.message);
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'upstream\nlocal work\n');
    assert.equal(git(root, 'ls-files', '--unmerged'), '');
    assert.match(state.prompt, /STASH RESTORATION/);
    assert.equal(state.generateCalls, 1);
    assert.equal(state.warnings.length + state.handoffs.length, 0);
  });
});

test('real Auto Rebase resolves committed conflicts then restores uncommitted work without Chat', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.realCore = true;
    await fs.writeFile(path.join(root, 'file.txt'), 'local feature\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-m', 'Local feature');
    await advanceRemote(root, 'upstream\n', 'file.txt');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'uncommitted work\n');
    state.resolution = { resolved: true, reason: 'Both behaviors required', files: [{ path: 'file.txt', content: 'upstream\nlocal feature\n', confidence: 'high', reason: 'Combine changes' }] };
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed', result.message);
    assert.equal(git(root, 'branch', '--show-current'), 'work');
    assert.equal(git(root, 'ls-files', '--unmerged'), '');
    assert.equal(git(root, 'show', 'HEAD:file.txt'), 'upstream\nlocal feature');
    assert.equal((await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).trim(), 'uncommitted work');
    assert.equal(state.generateCalls, 1);
    assert.equal(state.warnings.length + state.handoffs.length, 0);
  });
});

test('Auto Rebase investigates model-requested source before resolving instead of handing off', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { runs }) => {
    state.conflicts = [conflict];
    state.resolutions = [
      { resolved: false, reason: 'Need caller contract', contextPaths: ['caller.ts', '../outside', '.env'], files: [] },
      { resolved: true, reason: 'Caller establishes both behaviors', files: [{ path: 'file.txt', content: 'combined\n', confidence: 'high', reason: 'Verified caller' }] }
    ];
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed');
    assert.equal(state.generateCalls, 2);
    assert.equal(state.contexts.length, 4);
    assert.deepEqual(state.contexts[2].files, [{ path: 'caller.ts' }]);
    assert.match(state.prompt, /Additional revision-pinned evidence/);
    assert.equal(state.parsed.resolved, true);
    assert.equal(state.handoffs.length, 0);
  });
});

test('Auto Rebase automatically retains/restores local work and persists recovery receipt', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'dirty\n');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'untracked\n');
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed');
    assert.equal(state.remote, 'origin');
    assert.equal(state.warnings.length, 0);
    const stash = git(root, 'rev-parse', 'refs/stash');
    assert.ok(result.output.includes(stash));
    assert.match(result.output, /refs\/cmsis-dev\/auto-rebase\/test/);
    assert.equal(await fs.readFile(result.outputUri, 'utf8'), result.output);
    assert.equal(git(root, 'show', `${stash}:file.txt`), 'dirty');
    assert.equal(git(root, 'show', `${stash}^3:scratch.txt`), 'untracked');
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'dirty\n');
    assert.equal((await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'untracked\n');
    assert.match(result.output, /Phase: stash[\s\S]*reapplied/);
    assert.match(path.basename(result.outputUri), /^auto-rebase-\d{4}-\d{2}-\d{2}T/);
    assert.equal(state.handoffs.length, 0);
  });
});

test('Auto Rebase leaves its stash intact and returns recovery details for a paused rebase', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'stashed local work\n');
    state.pending = true;
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'needs-attention');
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).trim(), 'original');
    assert.equal(git(root, 'show', 'refs/stash:file.txt'), 'stashed local work');
    assert.match(result.output, /Phase: rebase/);
    assert.equal(result.rebaseRecoveryRoot, root);
    assert.equal(state.handoffs.length, 0);
  });
});

test('Auto Rebase rejects untrusted input, operations and changed snapshots without writes', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.trusted = false;
    assert.equal((await runAutoRebaseAction(runs, {})).status, 'failed');
    state.trusted = true;
    assert.equal((await runAutoRebaseAction(runs, { inputs: { command: 'unsafe' } })).status, 'failed');
    assert.equal((await runAutoRebaseAction(runs, { inputs: { rootPath: os.tmpdir() } })).status, 'failed');
    assert.equal((await runAutoRebaseAction(runs, { inputs: { remote: 'unconfigured' } })).status, 'failed');
    await fs.writeFile(path.join(root, '.git', 'MERGE_HEAD'), git(root, 'rev-parse', 'HEAD'));
    assert.match((await runAutoRebaseAction(runs, {})).message, /Git operation/);
    await fs.rm(path.join(root, '.git', 'MERGE_HEAD'));
    git(root, 'remote', 'add', 'secondary', 'unused');
    state.onPick = async () => fs.writeFile(path.join(root, 'file.txt'), 'concurrent edit\n');
    assert.equal((await runAutoRebaseAction(runs, {})).status, 'failed');
    assert.equal(state.coreCalls, 0);
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'concurrent edit\n');
  });
});

test('Auto Rebase gathers pinned upstream/replay and parent evidence and returns the receipt to the caller', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.pending = true;
    state.conflicts = [conflict];
    const result = await runAutoRebaseAction(runs, { additionalInstructions: 'Preserve public API' });
    assert.equal(result.status, 'needs-attention');
    assert.equal(result.model, 'Configured model');
    assert.equal(state.contexts.length, 2);
    assert.match(state.contexts[0].parentWorkContext, /Parent issue/);
    assert.match(state.prompt, /ours is upstream\/current replay base/);
    assert.match(state.prompt, /Preserve public API/);
    assert.equal(state.parsed.resolved, false);
    assert.equal(result.rebaseRecoveryRoot, root);
    await fs.access(result.outputUri);
    assert.equal(state.handoffs.length, 0);
  });
});

test('sensitive/oversized conflicts and invalid JSON never become model resolutions', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { runs }) => {
    state.pending = true;
    state.conflicts = [{ ...conflict, path: '.env.production', current: 'sensitive data' }];
    await runAutoRebaseAction(runs, {});
    assert.equal(state.generateCalls, 0);
    assert.equal(state.parsed, undefined);
    state.conflicts = [{ ...conflict, current: 'x'.repeat(160001) }];
    await runAutoRebaseAction(runs, {});
    assert.equal(state.generateCalls, 0);
    state.conflicts = [conflict];
    state.raw = '{"resolved":true,"files":[]}';
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(state.parsed, undefined);
    assert.match(result.output, /required structured high-confidence/);
    assert.equal(state.generateCalls, 2, 'malformed JSON receives one correction attempt');
  });
});

test('fetch errors restore local work without Chat even if the receipt cannot be saved', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'dirty\n');
    state.coreError = new Error('Fetch interrupted');
    state.receiptError = true;
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'failed');
    assert.match(result.output, /Retained stash:/);
    assert.match(result.message, /Receipt could not be fully saved/);
    assert.match(result.message, /Local changes restored/);
    assert.equal(state.handoffs.length, 0);
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).trim(), 'dirty');
    assert.equal(git(root, 'show', 'refs/stash:file.txt'), 'dirty');
  });
});

test('unresolved conflicts return inline recovery details if the receipt cannot be saved', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.pending = true;
    state.conflicts = [conflict];
    state.receiptError = true;
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'needs-attention');
    assert.match(result.message, /Receipt could not be fully saved/);
    assert.equal(result.outputUri, undefined);
    assert.equal(result.rebaseRecoveryRoot, root);
    assert.match(result.output, /Phase: rebase/);
    assert.equal(state.handoffs.length, 0);
  });
});

test('failed rebase leaves the recovery stash untouched when HEAD has changed', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'local work\n');
    state.onCore = () => git(root, 'commit', '--allow-empty', '-m', 'Concurrent commit');
    state.coreError = new Error('Fetch interrupted');

    const result = await runAutoRebaseAction(runs, {});

    assert.equal(result.status, 'needs-attention');
    assert.match(result.output, /HEAD changed before recovery/);
    assert.equal(result.rebaseRecoveryRoot, undefined);
    assert.equal(git(root, 'show', 'refs/stash:file.txt'), 'local work');
    assert.equal(git(root, 'status', '--porcelain'), '');
  });
});

test('an operationally paused rebase without conflicts reports the error without opening Chat', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.onCore = () => fs.mkdir(path.join(root, '.git', 'rebase-merge'));
    state.coreError = new Error('Operational continuation failure');
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'needs-attention');
    assert.match(result.message, /Operational continuation failure/);
    assert.equal(state.handoffs.length, 0);
    assert.equal(git(root, 'ls-files', '--unmerged'), '');
  });
});

test('cancellation immediately after saving local work automatically restores it without Chat', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'staged local work\n');
    git(root, 'add', 'file.txt');
    await fs.writeFile(path.join(root, 'file.txt'), 'unstaged local work\n');
    let cancelled = false;
    const result = await runAutoRebaseAction(runs, {
      cancellationToken: { get isCancellationRequested() { return cancelled; } },
      onStatus: () => { cancelled = true; }
    });
    assert.equal(result.status, 'cancelled', result.message);
    assert.equal(state.coreCalls + state.handoffs.length, 0);
    assert.equal(git(root, 'show', ':file.txt'), 'staged local work');
    assert.equal((await fs.readFile(path.join(root, 'file.txt'), 'utf8')).trim(), 'unstaged local work');
    assert.match(result.message, /Local changes restored/);
  });
});

test('replay patch survives large context and valid high-confidence JSON reaches the core', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    git(root, 'update-ref', 'REBASE_HEAD', 'HEAD');
    state.context = 'context evidence '.repeat(7000);
    state.conflicts = [conflict];
    state.resolution = { resolved: true, reason: 'Combined verified behavior', files: [{ path: 'file.txt', content: 'upstream+replay\n', confidence: 'high', reason: 'Both edits retained' }] };
    const result = await runAutoRebaseAction(runs, {});
    assert.equal(result.status, 'completed');
    assert.deepEqual(state.parsed, state.resolution);
    assert.match(state.prompt, /Current replay commit\/patch/);
    assert.match(state.prompt, /\+original/);
    assert.equal(state.handoffs.length, 0);
  });
});

test('credential-bearing Git errors are redacted before receipts without opening Chat', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { runs }) => {
    state.coreError = new Error('fetch failed https://user:super-secret@example.invalid/repo?access_token=private-token');
    const result = await runAutoRebaseAction(runs, {});
    for (const text of [result.message, result.output, await fs.readFile(result.outputUri, 'utf8')]) {
      assert.doesNotMatch(text, /super-secret|private-token|user:/);
      assert.match(text, /\[redacted\]/);
    }
    assert.equal(state.handoffs.length, 0);
  });
});

test('cancelling Auto Rebase leaves local files untouched and does not call core', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    await fs.writeFile(path.join(root, 'file.txt'), 'dirty\n');
    const result = await runAutoRebaseAction(runs, { cancellationToken: { isCancellationRequested: true } });
    assert.equal(result.status, 'cancelled');
    assert.equal(state.coreCalls, 0);
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'dirty\n');
  });
});

test('real Auto Rebase resolves committed conflicts then restores uncommitted work when .cmsis-dev/chat-diagnostics is unignored', async () => {
  await withAction(async ({ runAutoRebaseAction }, state, { root, runs }) => {
    state.realCore = true;
    const diagDir = path.join(root, '.cmsis-dev', 'chat-diagnostics');
    await fs.mkdir(diagDir, { recursive: true });
    await fs.writeFile(path.join(diagDir, 'conversations.json'), '{"before":true}\n');
    await fs.writeFile(path.join(root, 'file.txt'), 'local feature\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-m', 'Local feature');
    await advanceRemote(root, 'upstream\n', 'file.txt');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'uncommitted work\n');
    state.resolution = { resolved: true, reason: 'Both behaviors required', files: [{ path: 'file.txt', content: 'upstream\nlocal feature\n', confidence: 'high', reason: 'Combine changes' }] };
    const modulePath = require.resolve('../out/workflows/autoRebase');
    assert.ok(modulePath);
    const result = await runAutoRebaseAction(runs, {
      onStatus: async (msg) => {
        if (/Resolving/.test(msg)) {
          await fs.writeFile(path.join(diagDir, 'conversations.json'), '{"duringConflict":true}\n');
        }
      }
    });
    assert.equal(result.status, 'completed', result.message);
    assert.equal((await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).trim(), 'uncommitted work');
    assert.equal(git(root, 'show', 'HEAD:file.txt'), 'upstream\nlocal feature');
    assert.equal(state.handoffs.length, 0);
  });
});
