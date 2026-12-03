const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createChangedGitRepo, run } = require('../scripts/smoke-utils');
const { snapshotCommitChanges, assertCommitSnapshot, describeCommitCandidates, parseCommitProposal, validateCommitSubject, commitApprovedChanges } = require('../out/commitChangesCore');

async function withRepo(callback) {
  const root = createChangedGitRepo('cmsis-dev-commit-test-');
  try { await callback(root, (args) => run('git', args, { cwd: root })); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('commits selected full working-tree files and untracked files, preserving unrelated partial staging', async () => {
  await withRepo(async (root, git) => {
    await fs.writeFile(path.join(root, 'other.txt'), 'base\n');
    git(['add', 'other.txt']); git(['commit', '-m', 'Add fixture']);
    await fs.writeFile(path.join(root, 'other.txt'), 'staged\n'); git(['add', 'other.txt']);
    await fs.writeFile(path.join(root, 'other.txt'), 'unstaged\n');
    git(['add', 'README.md']);
    await fs.appendFile(path.join(root, 'README.md'), 'Additional unstaged content\n');
    await fs.writeFile(path.join(root, 'new [literal].txt'), 'new content\n');
    const index = git(['show', ':other.txt']);
    const snapshot = await snapshotCommitChanges(root);
    assert.equal(snapshot.candidates.length, 3);
    const result = await commitApprovedChanges(root, snapshot, ['README.md', 'new [literal].txt'], 'Update documentation and add file');
    assert.equal(result.branch, 'main');
    assert.match(result.hash, /^[0-9a-f]{40,64}$/);
    assert.match(git(['show', 'HEAD:README.md']), /Additional unstaged content/);
    assert.equal(git(['show', 'HEAD:new [literal].txt']), 'new content\n');
    assert.equal(git(['show', 'HEAD:other.txt']), 'base\n');
    assert.equal(git(['show', ':other.txt']), index);
    assert.equal(await fs.readFile(path.join(root, 'other.txt'), 'utf8'), 'unstaged\n');
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'other.txt');
    assert.equal(git(['log', '-1', '--format=%B']).trim(), 'Update documentation and add file');
  });
});

test('supports staged deletions and staged renames without committing unrelated staged files', async () => {
  await withRepo(async (root, git) => {
    await fs.writeFile(path.join(root, 'delete.txt'), 'delete\n');
    await fs.writeFile(path.join(root, 'rename.txt'), 'rename\n');
    git(['add', 'delete.txt', 'rename.txt']); git(['commit', '-m', 'Add fixtures']);
    git(['rm', 'delete.txt']); git(['mv', 'rename.txt', 'renamed.txt']); git(['add', 'README.md']);
    const snapshot = await snapshotCommitChanges(root);
    assert.deepEqual(snapshot.candidates.map((file) => file.path).sort(), ['README.md', 'delete.txt', 'rename.txt', 'renamed.txt']);
    await commitApprovedChanges(root, snapshot, ['delete.txt', 'rename.txt', 'renamed.txt'], 'Remove obsolete file and rename fixture');
    assert.equal(git(['diff', '--cached', '--name-only']).trim(), 'README.md');
    assert.equal(git(['ls-tree', '--name-only', 'HEAD']).includes('delete.txt'), false);
    assert.match(git(['ls-tree', '--name-only', 'HEAD']), /renamed.txt/);
  });
});

test('detects branch, index, file-content and untracked changes during review', async () => {
  await withRepo(async (root, git) => {
    let snapshot = await snapshotCommitChanges(root);
    await fs.appendFile(path.join(root, 'README.md'), 'raced\n');
    await assert.rejects(commitApprovedChanges(root, snapshot, ['README.md'], 'Must not commit'), /changed during review/);
    snapshot = await snapshotCommitChanges(root);
    git(['add', 'README.md']);
    await assert.rejects(assertCommitSnapshot(root, snapshot), /changed during review/);
    snapshot = await snapshotCommitChanges(root);
    git(['checkout', '-b', 'different']);
    await assert.rejects(assertCommitSnapshot(root, snapshot), /changed during review/);
    snapshot = await snapshotCommitChanges(root);
    await fs.writeFile(path.join(root, 'new.txt'), 'new\n');
    await assert.rejects(assertCommitSnapshot(root, snapshot), /changed during review/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});

test('ignored files and saved runs are excluded; prompts use HEAD and include untracked content', async () => {
  await withRepo(async (root, git) => {
    await fs.writeFile(path.join(root, '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(root, 'ignored.txt'), 'must not read\n');
    await fs.writeFile(path.join(root, 'new.txt'), 'visible content\n');
    await fs.writeFile(path.join(root, '.env'), 'RAW_ENV_SECRET=never-expose\n');
    await fs.writeFile(path.join(root, 'api_secret.txt'), 'RAW_API_SECRET=never-expose\n');
    const runs = path.join(root, '.cmsis-dev', 'runs');
    await fs.mkdir(runs, { recursive: true }); await fs.writeFile(path.join(runs, 'receipt.md'), 'saved\n');
    const snapshot = await snapshotCommitChanges(root, [runs]);
    assert.ok(!snapshot.candidates.some((file) => file.path.includes('ignored') || file.path.includes('receipt')));
    assert.ok(snapshot.candidates.some((file) => file.path === '.env'));
    const context = await describeCommitCandidates(root, snapshot);
    assert.match(context, /Changed content/); assert.match(context, /visible content/);
    assert.match(context, /\[Sensitive file content omitted\]/);
    assert.doesNotMatch(context, /must not read|saved|never-expose/);
    assert.equal(git(['diff', '--cached', '--name-only']), '');
  });
});

test('excluded diagnostic content and staging changes do not invalidate review or enter a selective commit', async () => {
  await withRepo(async (root, git) => {
    const diagnostics = path.join(root, '.cmsis-dev', 'chat-diagnostics');
    await fs.mkdir(diagnostics, { recursive: true });
    const indexFile = path.join(diagnostics, 'conversations.json');
    await fs.writeFile(indexFile, '{}');
    git(['add', '--', indexFile]);
    const snapshot = await snapshotCommitChanges(root, [diagnostics]);
    await fs.writeFile(indexFile, '{"requests":1}');
    await fs.writeFile(path.join(diagnostics, 'request.json'), 'private fixture');
    git(['add', '--', indexFile]);
    await assertCommitSnapshot(root, snapshot, [diagnostics]);
    const staged = git(['show', ':.cmsis-dev/chat-diagnostics/conversations.json']);
    await commitApprovedChanges(root, snapshot, ['README.md'], 'Update documentation', [diagnostics]);
    assert.equal(git(['show', ':.cmsis-dev/chat-diagnostics/conversations.json']), staged);
    assert.equal(git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).trim(), 'README.md');
  });
});

test('snapshot errors identify content, staging, candidate and branch changes', async () => {
  await withRepo(async (root, git) => {
    let snapshot = await snapshotCommitChanges(root);
    await fs.appendFile(path.join(root, 'README.md'), 'changed during review\n');
    await assert.rejects(assertCommitSnapshot(root, snapshot), /Files changed:.*README\.md/);
    snapshot = await snapshotCommitChanges(root);
    git(['add', 'README.md']);
    await assert.rejects(assertCommitSnapshot(root, snapshot), /Staging changed:.*README\.md/);
    snapshot = await snapshotCommitChanges(root);
    await fs.writeFile(path.join(root, 'new.txt'), 'new\n');
    await assert.rejects(assertCommitSnapshot(root, snapshot), /Files changed:.*new\.txt/);
    snapshot = await snapshotCommitChanges(root);
    git(['checkout', '-b', 'other-branch']);
    await assert.rejects(assertCommitSnapshot(root, snapshot), /Branch changed:.*main.*other-branch/);
  });
});

test('validates AI proposals, commit subjects and exact literal file selection before writes', async () => {
  await withRepo(async (root, git) => {
    const snapshot = await snapshotCommitChanges(root);
    assert.deepEqual(parseCommitProposal('```json\n{"files":["README.md","README.md"]}\n```', snapshot.candidates), ['README.md']);
    for (const value of ['{"files":[]}', '{"files":["../outside"]}', '{"files":[1]}', '{"files":"README.md"}']) {
      assert.throws(() => parseCommitProposal(value, snapshot.candidates));
    }
    for (const value of ['', '  ', 'first\nsecond', 'nul\0', 'x'.repeat(73)]) assert.ok(validateCommitSubject(value));
    assert.equal(validateCommitSubject('Update documentation'), undefined);
    await assert.rejects(commitApprovedChanges(root, snapshot, ['README.md', 'outside'], 'Not allowed'), /Select only/);
    await assert.rejects(commitApprovedChanges(root, snapshot, ['README.md'], 'two\nlines'), /single-line/);
    await assert.rejects(commitApprovedChanges(root, snapshot, ['README.md'], 'Cancel before writes', [], () => { throw new Error('cancelled'); }), /cancelled/);
    assert.equal(git(['diff', '--cached', '--name-only']), '');
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});

test('rejects detached HEAD and in-progress operations; normal Git hooks are honored', async () => {
  await withRepo(async (root, git) => {
    git(['checkout', '--detach']);
    await assert.rejects(snapshotCommitChanges(root));
    git(['checkout', 'main']);
    const mergeHead = path.join(root, '.git', 'MERGE_HEAD');
    await fs.writeFile(mergeHead, git(['rev-parse', 'HEAD']));
    await assert.rejects(snapshotCommitChanges(root), /Finish the current Git operation/);
    await fs.rm(mergeHead);
    const hooks = path.join(root, 'test-hooks'); await fs.mkdir(hooks);
    await fs.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho deliberate-hook-failure >&2\nexit 1\n', { mode: 0o755 });
    git(['config', 'core.hooksPath', hooks]);
    const snapshot = await snapshotCommitChanges(root, [hooks]);
    await assert.rejects(commitApprovedChanges(root, snapshot, ['README.md'], 'Hook must run', [hooks]), /deliberate-hook-failure/);
    assert.equal(git(['rev-list', '--count', 'HEAD']).trim(), '1');
  });
});
