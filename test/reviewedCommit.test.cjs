const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { createChangedGitRepo, run } = require('../scripts/smoke-utils');

async function withReviewedModules(callback) {
  const root = createChangedGitRepo('cmsis-dev-reviewed-commit-test-');
  const reviewedCommitPath = require.resolve('../out/reviewedCommit');
  const reviewChangesPath = require.resolve('../out/reviewChanges');
  const originalLoad = Module._load;
  const mocks = {
    vscode: {
      CancellationError: class extends Error {},
      ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
      commands: { executeCommand: async () => undefined },
      window: {
        showQuickPick: async () => undefined,
        showWarningMessage: async () => undefined
      }
    },
    './workflows/promptWorkflow': {
      generateWithLanguageModel: async () => {
        throw new Error('Unexpected language-model call in reviewedCommit tests.');
      }
    }
  };

  Module._load = function patchedLoad(request, parent, isMain) {
    if (parent?.filename === reviewChangesPath && Object.hasOwn(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[reviewedCommitPath];
  delete require.cache[reviewChangesPath];

  try {
    const reviewedCommit = require(reviewedCommitPath);
    const reviewChanges = require(reviewChangesPath);
    await callback(
      { ...reviewedCommit, ...reviewChanges },
      root,
      (args) => run('git', args, { cwd: root })
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[reviewedCommitPath];
    delete require.cache[reviewChangesPath];
    await fs.rm(root, { recursive: true, force: true });
  }
}

function createReviewedSelection(root, git, files) {
  const selected = [...new Set(files)].sort((left, right) => left.localeCompare(right));
  return {
    rootPath: root,
    branch: git(['branch', '--show-current']).trim(),
    head: git(['rev-parse', 'HEAD']).trim(),
    files: selected,
    index: selected.length ? git(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...selected]) : ''
  };
}

test('commits reviewed staged blobs while preserving later edits, unrelated staging, and hooks', async () => {
  await withReviewedModules(async ({ commitReviewedSelection }, root, git) => {
    const readmePath = path.join(root, 'README.md');
    const otherPath = path.join(root, 'other.txt');
    await fs.writeFile(otherPath, 'base\n');
    git(['add', 'other.txt']);
    git(['commit', '-m', 'Add unrelated fixture']);

    await fs.writeFile(otherPath, 'staged\n');
    git(['add', 'other.txt']);
    await fs.writeFile(otherPath, 'unstaged\n');

    await fs.writeFile(readmePath, '# Smoke\n\nReviewed staged line.\n');
    git(['add', 'README.md']);
    const selection = createReviewedSelection(root, git, ['README.md']);
    await fs.appendFile(readmePath, 'Later unstaged edit.\n');

    const hooksDir = path.join(root, 'hooks-ok');
    await fs.mkdir(hooksDir);
    await fs.writeFile(
      path.join(hooksDir, 'pre-commit'),
      '#!/bin/sh\necho reviewed-hook >> "$(git rev-parse --git-path reviewed-hook.log)"\n',
      { mode: 0o755 }
    );
    git(['config', 'core.hooksPath', hooksDir]);

    const stagedOther = git(['show', ':other.txt']);
    let beforeWriteCalls = 0;
    const commit = await commitReviewedSelection(selection, 'Commit reviewed README', () => {
      beforeWriteCalls += 1;
    });

    assert.equal(beforeWriteCalls, 1);
    assert.equal(commit.branch, 'main');
    assert.equal(commit.hash, git(['rev-parse', 'HEAD']).trim());
    assert.match(git(['show', 'HEAD:README.md']), /Reviewed staged line\./);
    assert.doesNotMatch(git(['show', 'HEAD:README.md']), /Later unstaged edit\./);
    assert.match(await fs.readFile(readmePath, 'utf8'), /Later unstaged edit\./);
    assert.equal(git(['show', ':other.txt']), stagedOther);
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'other.txt');
    assert.match(await fs.readFile(path.join(root, '.git', 'reviewed-hook.log'), 'utf8'), /reviewed-hook/);
  });
});

test('reports hook modifications to the committed tree without resetting the original staging', async () => {
  await withReviewedModules(async ({ commitReviewedSelection }, root, git) => {
    git(['add', 'README.md']);
    const selection = createReviewedSelection(root, git, ['README.md']);
    const hooksDir = path.join(root, 'hooks-modify');
    await fs.mkdir(hooksDir);
    await fs.writeFile(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\necho hook-content > hook-added.txt\ngit add hook-added.txt\n', { mode: 0o755 });
    git(['config', 'core.hooksPath', hooksDir]);
    const result = await commitReviewedSelection(selection, 'Commit with modifying hook', () => {});
    assert.match(result.warning, /hooks changed the committed tree/);
    assert.equal(git(['show', 'HEAD:hook-added.txt']), 'hook-content\n');
    assert.equal(git(['ls-files', '--', 'hook-added.txt']), '');
  });
});

test('supports reviewed staged additions and deletions', async () => {
  await withReviewedModules(async ({ describeReviewedSelection, commitReviewedSelection }, root, git) => {
    await fs.writeFile(path.join(root, 'delete-me.txt'), 'delete me\n');
    git(['add', 'delete-me.txt']);
    git(['commit', '-m', 'Add deletion fixture']);

    git(['rm', 'delete-me.txt']);
    await fs.writeFile(path.join(root, 'added-later.txt'), 'added\n');
    git(['add', 'added-later.txt']);

    const selection = createReviewedSelection(root, git, ['added-later.txt', 'delete-me.txt']);
    const diff = await describeReviewedSelection(selection);
    assert.match(diff, /diff --git a\/delete-me\.txt b\/delete-me\.txt/);
    assert.match(diff, /diff --git a\/added-later\.txt b\/added-later\.txt/);

    await commitReviewedSelection(selection, 'Apply reviewed add and delete', () => undefined);

    assert.equal(git(['show', 'HEAD:added-later.txt']), 'added\n');
    assert.throws(() => git(['show', 'HEAD:delete-me.txt']));
    assert.equal(git(['diff', '--cached', '--name-only', '--', 'added-later.txt', 'delete-me.txt']).trim(), '');

    await fs.writeFile(path.join(root, 'replace-dir'), 'was a file\n');
    git(['add', 'replace-dir']);
    git(['commit', '-m', 'Add file to replace with directory']);
    git(['rm', 'replace-dir']);
    await fs.mkdir(path.join(root, 'replace-dir'));
    await fs.writeFile(path.join(root, 'replace-dir', 'nested.txt'), 'now nested\n');
    git(['add', 'replace-dir/nested.txt']);

    const dirReplaceSelection = createReviewedSelection(root, git, ['replace-dir', 'replace-dir/nested.txt']);
    await commitReviewedSelection(dirReplaceSelection, 'Replace file with directory', () => undefined);
    assert.equal(git(['show', 'HEAD:replace-dir/nested.txt']), 'now nested\n');
  });
});

test('rejects stale reviewed selections when staged entries or HEAD change', async () => {
  await withReviewedModules(async ({ describeReviewedSelection, commitReviewedSelection }, root, git) => {
    const readmePath = path.join(root, 'README.md');
    await fs.writeFile(readmePath, '# Smoke\n\nVersion one.\n');
    git(['add', 'README.md']);
    const staleIndexSelection = createReviewedSelection(root, git, ['README.md']);

    await fs.writeFile(readmePath, '# Smoke\n\nVersion two.\n');
    git(['add', 'README.md']);
    await assert.rejects(
      describeReviewedSelection(staleIndexSelection),
      /Selected staged entries changed during review/
    );

    const staleHeadSelection = createReviewedSelection(root, git, ['README.md']);
    git(['commit', '-m', 'Advance head']);

    let beforeWriteCalls = 0;
    await assert.rejects(
      commitReviewedSelection(staleHeadSelection, 'Should not commit', () => {
        beforeWriteCalls += 1;
      }),
      /HEAD changed during review/
    );
    assert.equal(beforeWriteCalls, 0);
  });
});

test('guards reviewed flows for detached HEAD and merge-in-progress repositories', async () => {
  await withReviewedModules(async ({ describeReviewedSelection, prepareStagedReview }, root, git) => {
    git(['add', 'README.md']);
    const selection = createReviewedSelection(root, git, ['README.md']);

    git(['checkout', '--detach']);
    await assert.rejects(describeReviewedSelection(selection), /active local branch|detached HEAD/i);

    git(['checkout', 'main']);
    const mergeHeadPath = path.resolve(root, git(['rev-parse', '--git-path', 'MERGE_HEAD']).trim());
    await fs.mkdir(path.dirname(mergeHeadPath), { recursive: true });
    await fs.writeFile(mergeHeadPath, `${git(['rev-parse', 'HEAD']).trim()}\n`);

    await assert.rejects(
      prepareStagedReview({ rootPath: root, workspaceFolderName: 'fixture' }, {}, []),
      /Finish the current Git operation \(MERGE_HEAD\)/
    );
  });
});

test('preserves staged selection on hook failure and cleans temporary private indexes', async () => {
  await withReviewedModules(async ({ commitReviewedSelection }, root, git) => {
    git(['add', 'README.md']);
    const selection = createReviewedSelection(root, git, ['README.md']);

    const hooksDir = path.join(root, 'hooks-fail');
    await fs.mkdir(hooksDir);
    await fs.writeFile(
      path.join(hooksDir, 'pre-commit'),
      '#!/bin/sh\necho deliberate-hook-failure >&2\nexit 1\n',
      { mode: 0o755 }
    );
    git(['config', 'core.hooksPath', hooksDir]);

    const stagedReadme = git(['show', ':README.md']);
    const commitCountBefore = git(['rev-list', '--count', 'HEAD']).trim();
    await assert.rejects(
      commitReviewedSelection(selection, 'Hook failure should preserve staging', () => undefined),
      /deliberate-hook-failure|Commit failed/
    );
    assert.equal(git(['show', ':README.md']), stagedReadme);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), commitCountBefore);

    const tmpRoot = path.join(root, 'tmp-root');
    await fs.mkdir(tmpRoot);
    const originalTmpdir = os.tmpdir;
    os.tmpdir = () => tmpRoot;
    try {
      await assert.rejects(
        commitReviewedSelection(selection, 'Abort before write', () => {
          throw new Error('abort-before-commit');
        }),
        /abort-before-commit/
      );
    } finally {
      os.tmpdir = originalTmpdir;
    }

    const leftovers = (await fs.readdir(tmpRoot)).filter((entry) => entry.startsWith('cmsis-dev-reviewed-index-'));
    assert.equal(leftovers.length, 0);
  });
});


test('review and commit-message evidence omit sensitive diffs but the confirmed commit includes the selected blob', async () => {
  await withReviewedModules(async ({ prepareStagedReview, describeReviewedSelection, commitReviewedSelection }, root, git) => {
    await fs.writeFile(path.join(root, '.env'), 'SYNTHETIC_PRIVATE_CONTENT\n');
    git(['add', '--', '.env', 'README.md']);
    const review = await prepareStagedReview({ rootPath: root, workspaceFolderName: 'fixture' }, {}, []);
    assert.deepEqual([...review.reviewedSelection.files].sort(), ['.env', 'README.md']);
    for (const evidence of [review.values.fileSections, await describeReviewedSelection(review.reviewedSelection)]) {
      assert.match(evidence, /Changed content/);
      assert.match(evidence, /Sensitive file content omitted/);
      assert.doesNotMatch(evidence, /SYNTHETIC_PRIVATE_CONTENT/);
    }
    await commitReviewedSelection(review.reviewedSelection, 'Commit selected files', () => {});
    assert.equal(git(['show', 'HEAD:.env']).trim(), 'SYNTHETIC_PRIVATE_CONTENT');
  });
});
