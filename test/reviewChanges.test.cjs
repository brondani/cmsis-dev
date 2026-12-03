const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const { createChangedGitRepo, run } = require('../scripts/smoke-utils');

async function withReviewModule(callback) {
  const root = createChangedGitRepo('cmsis-dev-review-test-');
  const modulePath = require.resolve('../out/reviewChanges');
  const originalLoad = Module._load;
  const state = {
    proposal: '{"files":[],"reason":""}',
    selectedStagePaths: undefined,
    selectedCommitHashes: undefined,
    cancelStageSelection: false,
    confirmStage: true,
    modelCalls: 0,
    quickPickCalls: [],
    warningCalls: []
  };
  const mocks = {
    vscode: {
      CancellationError: class extends Error {},
      ThemeIcon: class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } },
      ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
      commands: { executeCommand: async () => undefined },
      window: {
        showQuickPick: async (items, options) => {
          state.quickPickCalls.push({ items, options });
          if (options?.title === 'Review Changes: select additional files to stage') {
            if (state.cancelStageSelection) {
              return undefined;
            }
            if (!state.selectedStagePaths) {
              return items.filter((item) => item.picked);
            }
            return items.filter((item) => state.selectedStagePaths.includes(item.path));
          }
          if (options?.title === 'Review Commits: select commits') {
            if (state.pickManualCommits) {
              return items.filter((item) => item.value === '__manual_commits__');
            }
            const hashes = state.selectedCommitHashes ?? [];
            return items.filter((item) => hashes.includes(item.hash));
          }
          return undefined;
        },
        showInputBox: async (options) => {
          state.inputBoxCalls = (state.inputBoxCalls ?? []);
          state.inputBoxCalls.push(options);
          return state.manualCommitsInput;
        },
        showWarningMessage: async (...args) => {
          state.warningCalls.push(args);
          return state.confirmStage ? 'Stage Files' : undefined;
        }
      }
    },
    './workflows/promptWorkflow': {
      generateWithLanguageModel: async (_prompt, options) => {
        state.modelCalls += 1;
        state.lastModelOptions = options;
        return { content: state.proposal, modelName: 'Test model', agentName: 'VS Code Chat', metrics: {} };
      }
    }
  };

  Module._load = function patchedLoad(request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[modulePath];
  try {
    await callback(require(modulePath), state, root, (args) => run('git', args, { cwd: root }));
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('prepareStagedReview auto-stages a sole changed file without model ambiguity', async () => {
  await withReviewModule(async ({ prepareStagedReview }, state, root, git) => {
    const result = await prepareStagedReview(
      { rootPath: root, workspaceFolderName: 'fixture', owner: 'cmsis-dev-smoke', repo: 'repo' },
      {},
      []
    );

    assert.ok(result);
    assert.equal(state.modelCalls, 0);
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'README.md');
    assert.deepEqual(result.reviewedSelection.files, ['README.md']);
    assert.equal(result.reviewedSelection.tree, git(['write-tree']).trim());
    assert.equal(result.values.changedFilesCount, '1');
    assert.equal(result.values.defaultBranch, 'main');
    assert.match(result.values.fileSections, /Status: M/);
    assert.match(result.files[0].patch, /diff --git a\/README\.md b\/README\.md/);
  });
});

test('prepareStagedReview treats partially staged files as ambiguous and confirms full-file staging', async () => {
  await withReviewModule(async ({ prepareStagedReview }, state, root, git) => {
    git(['add', 'README.md']);
    await fs.appendFile(path.join(root, 'README.md'), 'Partial staging follow-up\n');

    state.proposal = '{"files":["README.md"],"reason":"Include the complete README edit."}';
    state.selectedStagePaths = ['README.md'];

    const result = await prepareStagedReview(
      { rootPath: root, workspaceFolderName: 'fixture' },
      { additionalInstructions: 'Prefer docs updates together.' },
      []
    );

    assert.ok(result);
    assert.equal(state.modelCalls, 1);
    assert.equal(state.quickPickCalls.length, 1);
    assert.equal(state.quickPickCalls[0].items[0].iconPath.color.id, 'list.warningForeground');
    assert.equal(state.warningCalls.length, 1);
    assert.match(state.warningCalls[0][1].detail, /partially staged/i);
    assert.match(git(['show', ':README.md']), /Partial staging follow-up/);
    assert.deepEqual(result.reviewedSelection.files, ['README.md']);
  });
});

test('assertReviewedSelection checks only selected paths in the staged index', async () => {
  await withReviewModule(async ({ prepareStagedReview, assertReviewedSelection }, _state, root, git) => {
    const prepared = await prepareStagedReview(
      { rootPath: root, workspaceFolderName: 'fixture' },
      {},
      []
    );
    assert.ok(prepared);

    await fs.writeFile(path.join(root, 'other.txt'), 'other\n');
    git(['add', 'other.txt']);
    await assert.doesNotReject(assertReviewedSelection(root, prepared.reviewedSelection));

    await fs.appendFile(path.join(root, 'README.md'), 'changed later\n');
    git(['add', 'README.md']);
    await assert.rejects(assertReviewedSelection(root, prepared.reviewedSelection), /Selected staged entries changed/);
  });
});

test('cancelled staging leaves the original partially staged content intact', async () => {
  await withReviewModule(async ({ prepareStagedReview }, state, root, git) => {
    git(['add', 'README.md']);
    const staged = git(['show', ':README.md']);
    await fs.appendFile(path.join(root, 'README.md'), 'Not staged\n');
    state.selectedStagePaths = ['README.md']; state.confirmStage = false;
    assert.equal(await prepareStagedReview({ rootPath: root, workspaceFolderName: 'fixture' }, {}, []), undefined);
    assert.equal(git(['show', ':README.md']), staged);
    assert.match(git(['diff']), /Not staged/);
  });
});

for (const format of ['sha1', 'sha256']) {
  test(`collectCommitReview compares root and multiple commits without writes (${format})`, async () => {
    await withReviewModule(async ({ collectCommitReview }, _state, root) => {
      const repo = path.join(root, format);
      await fs.mkdir(repo);
      const git = (args) => run('git', args, { cwd: repo });
      git(['init', `--object-format=${format}`, '-b', 'main']);
      git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@example.com']);
      await fs.writeFile(path.join(repo, 'source.txt'), 'initial\n');
      git(['add', '.']); git(['commit', '-m', 'Root']);
      const first = git(['rev-parse', 'HEAD']).trim();
      await fs.appendFile(path.join(repo, 'source.txt'), 'second\n');
      git(['add', '.']); git(['commit', '-m', 'Second']);
      const second = git(['rev-parse', 'HEAD']).trim();
      const before = git(['status', '--porcelain=v1']);
      const result = await collectCommitReview({ rootPath: repo, workspaceFolderName: 'fixture' }, { inputs: { commits: `${first} ${second}` } });
      assert.deepEqual(result.commits, [first, second]);
      assert.match(result.values.selectedCommits, /root commit/);
      assert.match(result.values.fileSections, /initial/);
      assert.match(result.values.fileSections, /second/);
      assert.deepEqual(result.files.map((file) => file.revision), [first, second]);
      assert.equal(git(['rev-parse', 'HEAD']).trim(), second);
      assert.equal(git(['status', '--porcelain=v1']), before);
    });
  });
}

test('a large first commit does not crowd a later commit out of the primary patch', async () => {
  await withReviewModule(async ({ collectCommitReview }, _state, root, git) => {
    for (let i = 0; i < 15; i++) await fs.writeFile(path.join(root, `batch${i}.js`), 'refreshState(queue);\n'.repeat(400));
    git(['add', '.']); git(['commit', '-m', 'Large first change']);
    await fs.writeFile(path.join(root, 'last.js'), 'await queue.drain();\n');
    git(['add', 'last.js']); git(['commit', '-m', 'Small later change']);
    const result = await collectCommitReview({ rootPath: root, workspaceFolderName: 'fixture' }, { inputs: { commits: 'HEAD^ HEAD' } });
    const patch = result.values.fileSections;
    assert.ok(patch.length <= 80_000);
    assert.match(patch, /Diff truncated at File: batch\d+\.js/);
    assert.match(patch, /File: last.js[^]*\+await queue\.drain\(\);/);
  });
});

test('collectCommitReview resolves explicit refs and labels merge commits as first-parent reviews', async () => {
  await withReviewModule(async ({ collectCommitReview }, state, root, git) => {
    git(['add', 'README.md']);
    git(['commit', '-m', 'Update readme']);

    git(['checkout', '-b', 'feature']);
    await fs.writeFile(path.join(root, 'feature.txt'), 'feature\n');
    git(['add', 'feature.txt']);
    git(['commit', '-m', 'Add feature file']);

    git(['checkout', 'main']);
    await fs.writeFile(path.join(root, 'main.txt'), 'main\n');
    git(['add', 'main.txt']);
    git(['commit', '-m', 'Add main file']);
    git(['merge', '--no-ff', 'feature', '-m', 'Merge feature branch']);

    const mergeHash = git(['rev-parse', 'HEAD']).trim();
    const result = await collectCommitReview(
      { rootPath: root, workspaceFolderName: 'fixture', owner: 'org', repo: 'repo' },
      { inputs: { commits: 'HEAD' } },
      'targetCommits'
    );

    assert.ok(result);
    assert.deepEqual(result.commits, [mergeHash]);
    assert.equal(result.values.targetCommits, mergeHash);
    assert.equal(result.values.targetCommits_selectedCommits, result.values.selectedCommits);
    assert.equal(result.values.targetCommits_owner, 'org');
    assert.match(result.values.selectedCommits, new RegExp(mergeHash));
    assert.match(result.values.selectedCommits, /first-parent/i);
    assert.match(result.values.fileSections, /Merge commit: yes \(first-parent only:/i);
    assert.ok(result.files.some((file) => file.path === 'feature.txt'));
    assert.equal(git(['branch', '--show-current']).trim(), 'main');
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), '');

    await assert.rejects(
      collectCommitReview({ rootPath: root, workspaceFolderName: 'fixture' }, { inputs: { commits: '--all' } }),
      /Invalid commit reference/
    );

    const rangeResult = await collectCommitReview(
      { rootPath: root, workspaceFolderName: 'fixture' },
      { inputs: { commits: 'HEAD~1..HEAD' } }
    );
    assert.ok(rangeResult);
    assert.ok(rangeResult.commits.includes(mergeHash));

    state.pickManualCommits = true;
    state.manualCommitsInput = 'HEAD~1..HEAD';
    const interactiveRange = await collectCommitReview(
      { rootPath: root, workspaceFolderName: 'fixture' },
      {}
    );
    assert.ok(interactiveRange);
    assert.deepEqual(interactiveRange.commits, rangeResult.commits);
  });
});

test('prepareStagedReview forwards modelId, populates input-scoped placeholders, reports clean repos, and never auto-stages sensitive or oversized untracked files', async () => {
  await withReviewModule(async ({ prepareStagedReview }, state, root, git) => {
    git(['checkout', '--', 'README.md']);
    let cleanRepoReported = false;
    assert.equal(
      await prepareStagedReview(
        { rootPath: root, workspaceFolderName: 'fixture' },
        { onNoChanges: () => { cleanRepoReported = true; } },
        []
      ),
      undefined
    );
    assert.equal(cleanRepoReported, true);

    await fs.writeFile(path.join(root, '.env'), 'SECRET_KEY=do_not_auto_stage\n');
    state.cancelStageSelection = true;
    assert.equal(
      await prepareStagedReview(
        { rootPath: root, workspaceFolderName: 'fixture' },
        { modelId: 'gpt-6-sol' },
        []
      ),
      undefined
    );
    assert.equal(state.modelCalls, 1, 'sensitive sole untracked file requires picker rather than silent auto-stage');
    assert.equal(state.lastModelOptions.modelId, 'gpt-6-sol');
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), '');
    await fs.rm(path.join(root, '.env'));

    await fs.writeFile(path.join(root, 'huge.txt'), 'a'.repeat(125_000));
    assert.equal(
      await prepareStagedReview(
        { rootPath: root, workspaceFolderName: 'fixture' },
        { modelId: 'gpt-6-astra' },
        []
      ),
      undefined
    );
    assert.equal(state.lastModelOptions.modelId, 'gpt-6-astra');
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), '');
    await fs.rm(path.join(root, 'huge.txt'));

    await fs.writeFile(path.join(root, 'note.txt'), 'small safe text\n');
    state.cancelStageSelection = false;
    const prepared = await prepareStagedReview(
      { rootPath: root, workspaceFolderName: 'fixture', owner: 'org', repo: 'repo' },
      {},
      [],
      'changes'
    );
    assert.ok(prepared);
    assert.equal(prepared.values.changes, root);
    assert.equal(prepared.values.changes_changedFilesCount, '1');
    assert.equal(prepared.values.changes_owner, 'org');
    assert.match(prepared.values.changes_fileSections, /note\.txt/);
  });
});
