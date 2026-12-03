const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');
const gitCore = require('../out/localGitCore');

function run(command, args, options = {}) {
  return cp.execFileSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe']
  }).trim();
}

async function createFixture() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-start-work-'));
  const remote = path.join(tempRoot, 'remote.git');
  const seed = path.join(tempRoot, 'seed');
  const workspace = path.join(tempRoot, 'workspace');
  const runsDir = path.join(tempRoot, '.cmsis-dev', 'runs');

  await fs.mkdir(seed, { recursive: true });
  run('git', ['init', '--bare', remote]);
  run('git', ['init'], { cwd: seed });
  run('git', ['checkout', '-b', 'main'], { cwd: seed });
  run('git', ['config', 'user.email', 'cmsis-dev-smoke@example.invalid'], { cwd: seed });
  run('git', ['config', 'user.name', 'CMSIS-Dev Smoke'], { cwd: seed });
  await fs.writeFile(path.join(seed, 'README.md'), '# Seed\n', 'utf8');
  run('git', ['add', 'README.md'], { cwd: seed });
  run('git', ['commit', '-m', 'Initial commit'], { cwd: seed });
  run('git', ['remote', 'add', 'origin', remote], { cwd: seed });
  run('git', ['push', '-u', 'origin', 'main'], { cwd: seed });
  run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  run('git', ['clone', remote, workspace]);
  run('git', ['config', 'user.email', 'cmsis-dev-smoke@example.invalid'], { cwd: workspace });
  run('git', ['config', 'user.name', 'CMSIS-Dev Smoke'], { cwd: workspace });

  await fs.writeFile(path.join(seed, 'README.md'), '# Seed\n\nRemote update\n', 'utf8');
  run('git', ['commit', '-am', 'Remote update'], { cwd: seed });
  run('git', ['push', 'origin', 'main'], { cwd: seed });
  const latestRemoteMain = run('git', ['rev-parse', 'HEAD'], { cwd: seed });

  return { tempRoot, remote, seed, workspace, runsDir, latestRemoteMain };
}

async function withStartWork(runTest) {
  const fixture = await createFixture();
  const modulePath = require.resolve('../out/workflows/startWork');
  const originalLoad = Module._load;
  const state = {
    quickPickCalls: [],
    inputCalls: [],
    warningCalls: [],
    repos: [{ rootPath: fixture.workspace, workspaceFolderName: 'workspace', owner: 'org', repo: 'repo' }],
    stashDecision: 'Stash and Continue',
    issueState: 'open',
    listIssues: [{
      number: 42,
      title: 'Fix startup workflow',
      htmlUrl: 'https://github.com/org/repo/issues/42',
      author: 'dev',
      body: 'Issue body from list',
      state: 'open',
      labels: ['bug'],
      assignees: [],
      commentsCount: 0
    }]
  };
  const uri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => fsPath });

  const mocks = {
    '../localGitCore': {
      ...gitCore,
      runGitCommand: (root, args, options) => {
        if (state.stashError && args[0] === 'stash' && args[1] === 'push') {
          return Promise.reject(state.stashError);
        }
        return gitCore.runGitCommand(root, args, options);
      }
    },
    vscode: {
      CancellationError: class extends Error {},
      Uri: { file: uri },
      workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(fixture.workspace), name: 'workspace' }] },
      commands: { executeCommand: async () => {} },
      window: {
        showQuickPick: async (items, options) => {
          state.quickPickCalls.push({ items, options });
          if (items[0]?.repository) return items.filter((item) => state.selectedRoots.includes(item.repository.rootPath));
          if (options.canPickMany) {
            if (state.pickManualEntry) {
              return [items.find((item) => item.value === '__manual_entry__')];
            }
            return [items.find((item) => item.issue)];
          }
          return items[0];
        },
        showInputBox: async (options) => {
          state.inputCalls.push(options);
          if (state.cancelManualInput && /manual issues/i.test(options.title ?? '')) {
            return undefined;
          }
          return state.branchResponses ? state.branchResponses.shift() : options.value;
        },
        showWarningMessage: async (message, config, ...choices) => {
          state.warningCalls.push({ message, config, choices });
          if (/stash before creating/i.test(message)) {
            return state.stashDecision;
          }
          return choices[0];
        }
      }
    },
    '../github': {
      resolveGitReposFromWorkspace: async () => state.repos,
      listOpenIssues: async () => state.listIssues,
      getIssue: async (owner, repo, number) => ({
        number,
        title: `Issue ${number}`,
        htmlUrl: `https://github.com/${owner}/${repo}/issues/${number}`,
        author: 'dev',
        body: `Issue ${number} body`,
        state: state.issueState,
        labels: [],
        assignees: [],
        commentsCount: 0
      })
    },
    '../secrets': { getGitHubToken: async () => undefined }
  };

  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[modulePath];
  try {
    await runTest(require(modulePath), state, fixture);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    await fs.rm(fixture.tempRoot, { recursive: true, force: true });
  }
}

test('Start Work stashes changes, branches from fresh remote tip, and persists branch context', async () => {
  await withStartWork(async ({ runStartWork, getBranchWorkContext }, state, fixture) => {
    await fs.writeFile(path.join(fixture.workspace, 'scratch.txt'), 'local scratch\n', 'utf8');

    const result = await runStartWork(fixture.runsDir, { cancellationToken: { isCancellationRequested: false } });
    assert.equal(result.status, 'completed');
    assert.equal(result.actionId, 'start-work');
    assert.deepEqual(result.explainIssueInputs, { issue: { owner: 'org', repo: 'repo', issueNumber: 42 } });
    assert.match(result.workInstructions, /Fix startup workflow/);

    assert.equal(result.output, undefined, 'Start Work no longer emits a partial copied-issue receipt; the chained Explain Issue run owns the explanation output');
    assert.equal(result.outputUri, undefined, 'Start Work writes no saved run of its own; the timestamp-named Explain Issue run is the saved artifact');
    const runFiles = await fs.readdir(fixture.runsDir).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    assert.deepEqual(runFiles.filter((name) => name.startsWith('start-work')), [], 'no UUID-named start-work receipt file is written');

    const currentBranch = run('git', ['branch', '--show-current'], { cwd: fixture.workspace });
    assert.equal(currentBranch, 'issue/42-fix-startup-workflow');

    const head = run('git', ['rev-parse', 'HEAD'], { cwd: fixture.workspace });
    assert.equal(head, fixture.latestRemoteMain, 'branch uses the fetched remote tip');

    const stashHash = run('git', ['rev-parse', '--verify', 'refs/stash'], { cwd: fixture.workspace });
    assert.match(result.message, new RegExp(stashHash));

    const context = await getBranchWorkContext(fixture.workspace, currentBranch);
    assert.deepEqual(context?.issues.map((issue) => issue.number), [42]);
    assert.deepEqual(context?.references, []);

    const contextPath = run('git', ['rev-parse', '--git-path', 'cmsis-dev/work-context.json'], { cwd: fixture.workspace });
    const stored = JSON.parse(await fs.readFile(path.isAbsolute(contextPath) ? contextPath : path.join(fixture.workspace, contextPath), 'utf8'));
    assert.equal(stored.branches[currentBranch].issues[0].number, 42);

    assert.equal(state.quickPickCalls.length >= 1, true);
    assert.deepEqual(state.warningCalls.map((call) => call.choices), [['Stash and Continue', 'Continue Without Stashing']]);
  });
});

test('Start Work refuses in-progress Git operations before offering writes', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    await fs.writeFile(path.join(fixture.workspace, '.git', 'MERGE_HEAD'), `${fixture.latestRemoteMain}\n`);
    await fs.writeFile(path.join(fixture.workspace, 'scratch.txt'), 'keep local changes\n');
    const result = await runStartWork(fixture.runsDir, { inputs: { issues: '42' } });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /Start Work/);
    assert.equal(state.warningCalls.length, 0);
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'main');
    assert.equal(await fs.readFile(path.join(fixture.workspace, 'scratch.txt'), 'utf8'), 'keep local changes\n');
  });
});

test('Start Work reports the unreadable untracked path and stops before switching branches', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    await fs.writeFile(path.join(fixture.workspace, 'generated-link'), 'untracked content\n');
    state.stashError = new Error([
      "warning: in the working copy of 'scratch.txt', CRLF will be replaced by LF the next time Git touches it",
      'error: open("generated-link"): Invalid argument',
      'fatal: Unable to process path generated-link',
      'Cannot save the untracked files'
    ].join('\r\n'));

    const result = await runStartWork(fixture.runsDir, { inputs: { issues: '42' } });

    assert.equal(result.status, 'failed');
    assert.match(result.message, /Git could not stash the untracked files/);
    assert.match(result.message, /open\("generated-link"\): Invalid argument/);
    assert.match(result.message, /\.git\/info\/exclude/);
    assert.doesNotMatch(result.message, /CRLF will be replaced/);
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'main');
    assert.equal(run('git', ['stash', 'list'], { cwd: fixture.workspace }), '');
    assert.equal(await fs.readFile(path.join(fixture.workspace, 'generated-link'), 'utf8'), 'untracked content\n');
  });
});

test('Start Work treats non-GitHub URLs as supporting references, not a replacement for an issue', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    const result = await runStartWork(fixture.runsDir, { inputs: { issues: 'https://example.com/design' } });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /at least one open GitHub issue/);
    assert.equal(state.warningCalls.length, 0);
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'main');
  });
});

test('Start Work rejects closed issues supplied through inputs and leaves repository unchanged', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    state.issueState = 'closed';
    const beforeBranch = run('git', ['branch', '--show-current'], { cwd: fixture.workspace });

    const result = await runStartWork(fixture.runsDir, {
      inputs: {
        rootPath: fixture.workspace,
        issues: '42'
      },
      cancellationToken: { isCancellationRequested: false }
    });

    assert.equal(result.status, 'failed');
    assert.match(result.message, /open issues only/i);
    const afterBranch = run('git', ['branch', '--show-current'], { cwd: fixture.workspace });
    assert.equal(afterBranch, beforeBranch);
    const stashExists = cp.spawnSync('git', ['rev-parse', '--verify', 'refs/stash'], { cwd: fixture.workspace, encoding: 'utf8' }).status === 0;
    assert.equal(stashExists, false);
  });
});

test('Start Work ignores suffix-matching remote branch names and skips stashing on a clean checkout', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    run('git', ['push', 'origin', 'HEAD:refs/heads/archive/issue/42-issue-42'], { cwd: fixture.seed });

    const created = await runStartWork(fixture.runsDir, {
      inputs: { rootPath: fixture.workspace, issues: '42' },
      cancellationToken: { isCancellationRequested: false }
    });
    assert.equal(created.status, 'completed', created.message);
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'issue/42-issue-42');
    assert.equal(state.warningCalls.length, 0);
    assert.equal(run('git', ['stash', 'list'], { cwd: fixture.workspace }), '');
  });
});

test('a single affected checkout uses the coordinating repository name for an external issue', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    const result = await runStartWork(fixture.runsDir, { inputs: { issues: 'org/library#7' } });
    assert.equal(result.status, 'completed', result.message);
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'issue/org/library/7-issue-7');
    assert.equal(state.warningCalls.length, 0);
  });
});

test('Start Work shares a coordinator-qualified branch only across selected checkouts', async () => {
  await withStartWork(async ({ runStartWork, getBranchWorkContext }, state, fixture) => {
    for (const repo of ['library', 'unrelated']) {
      const rootPath = path.join(fixture.tempRoot, repo);
      run('git', ['clone', fixture.remote, rootPath]);
      state.repos.push({ rootPath, workspaceFolderName: repo, owner: 'org', repo });
    }
    const library = state.repos[1].rootPath;
    const scratch = path.join(library, 'scratch.txt');
    await fs.writeFile(scratch, 'keep me');
    state.selectedRoots = [fixture.workspace, library];
    const options = { inputs: { issues: '#42 Org/Repo#42 org/library#7' } };
    state.stashDecision = undefined;
    assert.equal((await runStartWork(fixture.runsDir, options)).status, 'cancelled');
    for (const cwd of state.selectedRoots) assert.equal(run('git', ['branch', '--show-current'], { cwd }), 'main');
    assert.equal(run('git', ['stash', 'list'], { cwd: library }), '');

    state.stashDecision = 'Continue Without Stashing';
    const result = await runStartWork(fixture.runsDir, options);
    assert.equal(result.status, 'completed', result.message);
    for (const cwd of state.selectedRoots) {
      const branch = run('git', ['branch', '--show-current'], { cwd });
      assert.equal(branch, 'issue/org/repo/42-issue-42');
      assert.equal(run('git', ['rev-parse', 'HEAD'], { cwd }), fixture.latestRemoteMain);
      const context = await getBranchWorkContext(cwd, branch);
      assert.deepEqual(context.issues.map(({ number }) => number), [42, 7]);
    }
    assert.equal(await fs.readFile(scratch, 'utf8'), 'keep me');
    assert.equal(run('git', ['stash', 'list'], { cwd: library }), '');
    assert.equal(run('git', ['branch', '--show-current'], { cwd: state.repos[2].rootPath }), 'main');
    assert.equal(state.warningCalls.length, 2);
    assert.ok(state.warningCalls.every(({ message }) => message.includes(library)));
  });
});

test('a collision in a later checkout is caught before any branch or stash is created', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    const other = path.join(fixture.tempRoot, 'other');
    run('git', ['clone', fixture.remote, other]);
    state.repos.push({ rootPath: other, workspaceFolderName: 'other', owner: 'org', repo: 'other' });
    state.selectedRoots = [fixture.workspace, other];
    const name = 'issue/org/repo/42-issue-42';
    run('git', ['branch', name], { cwd: other });
    state.branchResponses = [name, undefined];
    await fs.writeFile(path.join(fixture.workspace, 'scratch.txt'), 'local');
    assert.equal((await runStartWork(fixture.runsDir, { inputs: { issues: '42' } })).status, 'cancelled');
    assert.equal(state.warningCalls.length, 1);
    assert.match(state.warningCalls[0].message, /already exists/);
    assert.equal(run('git', ['branch', '--list', name], { cwd: fixture.workspace }), '');
    assert.equal(run('git', ['stash', 'list'], { cwd: fixture.workspace }), '');
  });
});

test('a context storage failure is reported without stopping other checkouts or the explanation', async () => {
  await withStartWork(async ({ runStartWork, getBranchWorkContext }, state, fixture) => {
    const other = path.join(fixture.tempRoot, 'other');
    run('git', ['clone', fixture.remote, other]);
    state.repos.push({ rootPath: other, workspaceFolderName: 'other', owner: 'org', repo: 'other' });
    state.selectedRoots = [fixture.workspace, other];
    await fs.writeFile(path.join(fixture.workspace, '.git', 'cmsis-dev'), 'not a directory');

    const result = await runStartWork(fixture.runsDir, { inputs: { issues: '42' } });
    assert.equal(result.status, 'completed', result.message);
    assert.ok(result.message.includes(`${fixture.workspace}: branch context was not saved:`));
    assert.deepEqual(result.explainIssueInputs, { issue: { owner: 'org', repo: 'repo', issueNumber: 42 } });
    for (const cwd of state.selectedRoots) {
      assert.equal(run('git', ['branch', '--show-current'], { cwd }), 'issue/org/repo/42-issue-42');
    }
    assert.equal((await getBranchWorkContext(other)).issues[0].number, 42);
  });
});

test('Start Work cancels cleanly on manual issue input escape', async () => {
  await withStartWork(async ({ runStartWork }, state, fixture) => {
    state.pickManualEntry = true;
    state.cancelManualInput = true;
    const cancelled = await runStartWork(fixture.runsDir, { cancellationToken: { isCancellationRequested: false } });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(run('git', ['branch', '--show-current'], { cwd: fixture.workspace }), 'main');
  });
});

test('Start Work saves context for a branch named __proto__', async () => {
  await withStartWork(async ({ runStartWork, getBranchWorkContext }, state, fixture) => {
    state.branchResponses = ['__proto__'];
    const result = await runStartWork(fixture.runsDir, { inputs: { issues: '#42' } });
    assert.equal(result.status, 'completed', result.message);
    assert.equal((await getBranchWorkContext(fixture.workspace)).issues[0].number, 42);
  });
});
