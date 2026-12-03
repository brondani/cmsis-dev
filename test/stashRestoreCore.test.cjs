const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fssync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { restoreRebaseStash } = require('../out/stashRestoreCore');

const BASE = path.join(os.tmpdir(), 'cmsis-dev-stashrestore-test-tmp');

function git(cwd, args) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function tryGit(cwd, args) {
  try { return git(cwd, args); } catch { return undefined; }
}

function configure(repo) {
  git(repo, ['config', 'user.email', 'stash-restore@example.invalid']);
  git(repo, ['config', 'user.name', 'Stash Restore']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
}

function write(repo, rel, content) {
  fssync.writeFileSync(path.join(repo, rel), content);
}

function read(repo, rel) {
  return fssync.readFileSync(path.join(repo, rel), 'utf8');
}

function head(repo) {
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function branchName(repo) {
  return git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim();
}

function porcelain(repo) {
  return git(repo, ['status', '--porcelain=v1']);
}

// Retain the stash exactly as the parent would: a dangling commit kept alive by a ref.
function createRetainedStash(repo, message = 'wip') {
  const hash = git(repo, ['stash', 'create', message]).trim();
  assert.ok(hash, 'git stash create produced a hash');
  git(repo, ['update-ref', 'refs/cmsis-dev/stash/test', hash]);
  return hash;
}

function stashRetained(repo, hash) {
  return (tryGit(repo, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`]) || '').trim() === hash;
}

function baseOptions(repo, overrides = {}) {
  const current = head(repo);
  return Object.assign({
    resolveConflicts: async () => { throw new Error('resolveConflicts should not have been called.'); },
    branch: branchName(repo),
    originalHead: current,
    upstreamHead: current,
    backupRef: 'refs/cmsis-dev/auto-rebase/test'
  }, overrides);
}

// Single repo with the given committed base files; cleaned up afterwards.
async function withRepo(name, baseFiles, fn) {
  const dir = path.join(BASE, `${name}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  git(dir, ['init']);
  configure(dir);
  for (const [rel, content] of Object.entries(baseFiles)) write(dir, rel, content);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  try {
    await fn({ repo: dir });
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('clean staged + unstaged changes are restored with their index distinction preserved', async () => {
  await withRepo('clean', { 'a.txt': 'base\n', 'b.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'staged\n');
    git(repo, ['add', 'a.txt']);
    write(repo, 'b.txt', 'unstaged\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    assert.equal(porcelain(repo).trim(), '');
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo));

    assert.equal(result.status, 'completed');
    assert.equal(result.restored, true);
    assert.equal(result.indexPreserved, true);
    assert.deepEqual(result.conflicts, []);
    const porc = porcelain(repo);
    assert.match(porc, /^M {2}a\.txt$/m); // staged
    assert.match(porc, /^ M b\.txt$/m);   // unstaged
    assert.equal(read(repo, 'a.txt'), 'staged\n');
    assert.equal(read(repo, 'b.txt'), 'unstaged\n');
    assert.equal(head(repo), before, 'branch HEAD is never moved');
    assert.ok(stashRetained(repo, stash), 'retained stash is never dropped');
  });
});

test('same-file staged and unstaged edits retain their exact index distinction', async () => {
  await withRepo('partial-index', { 'a.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'staged version\n');
    git(repo, ['add', 'a.txt']);
    write(repo, 'a.txt', 'staged version\nunstaged addition\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo));

    assert.equal(result.status, 'completed');
    assert.equal(result.indexPreserved, true);
    assert.equal(git(repo, ['show', ':a.txt']), 'staged version\n');
    assert.equal(read(repo, 'a.txt'), 'staged version\nunstaged addition\n');
    assert.match(porcelain(repo), /^MM a\.txt$/m);
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
    const retry = await restoreRebaseStash(repo, stash, baseOptions(repo));
    assert.equal(retry.status, 'needs-attention');
    assert.match(retry.reason, /unexpectedly dirty/);
    assert.equal(read(repo, 'a.txt'), 'staged version\nunstaged addition\n');
  });
});

test('restoring never moves the branch HEAD or creates a commit', async () => {
  await withRepo('unchanged-head', { 'a.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'local change\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    const before = head(repo);
    const countBefore = git(repo, ['rev-list', '--count', 'HEAD']).trim();

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo));

    assert.equal(result.status, 'completed');
    assert.equal(result.restored, true);
    assert.equal(head(repo), before);
    assert.equal(git(repo, ['rev-list', '--count', 'HEAD']).trim(), countBefore);
    assert.ok(stashRetained(repo, stash));
  });
});

test('index-apply failure falls back to no-index apply and resolves conflicts via the model', async () => {
  await withRepo('fallback', { 'a.txt': 'l1\nl2\nl3\n' }, async ({ repo }) => {
    // Stash a staged edit, then move HEAD so the staged patch cannot be reinstated (--index fails cleanly).
    write(repo, 'a.txt', 'l1\nSTAGED\nl3\n');
    git(repo, ['add', 'a.txt']);
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'l1\nHEAD\nl3\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rebased branch edit']);
    const before = head(repo);

    let seen;
    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, {
      resolveConflicts: async (conflicts, context) => {
        seen = { conflicts, context };
        return { resolved: true, reason: 'merged', files: [{ path: 'a.txt', content: 'l1\nHEAD+STAGED\nl3\n', confidence: 'high', reason: 'Keep both.' }] };
      }
    }));

    assert.ok(seen, 'resolver was called');
    assert.equal(seen.context.phase, 'stash');
    assert.equal(seen.context.branch, branchName(repo));
    assert.equal(seen.conflicts.length, 1);
    assert.equal(seen.conflicts[0].path, 'a.txt');
    assert.match(seen.conflicts[0].ours, /HEAD/);    // ours = rebased branch
    assert.match(seen.conflicts[0].theirs, /STAGED/); // theirs = stashed local work
    assert.match(seen.conflicts[0].current, /<<<<<<</);

    assert.equal(result.status, 'completed');
    assert.equal(result.restored, true);
    assert.equal(result.indexPreserved, false);
    assert.deepEqual(result.conflicts, ['a.txt']);
    assert.equal(read(repo, 'a.txt'), 'l1\nHEAD+STAGED\nl3\n');
    assert.doesNotMatch(read(repo, 'a.txt'), /<<<<<<</);
    assert.equal(git(repo, ['ls-files', '--unmerged', '-z']).length, 0);
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
  });
});

test('failed fallback reports partial untracked restoration and refuses a blind retry', async () => {
  await withRepo('partial-fallback', { 'a.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'staged\n');
    git(repo, ['add', 'a.txt']);
    write(repo, 'collision.txt', 'stashed untracked\n');
    write(repo, 'restored.txt', 'restorable untracked\n');
    git(repo, ['stash', 'push', '--include-untracked', '-m', 'local work']);
    const stash = git(repo, ['rev-parse', 'refs/stash']).trim();
    write(repo, 'a.txt', 'staged\n');
    write(repo, 'collision.txt', 'upstream tracked\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'upstream includes tracked edit and colliding path']);
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo));

    assert.equal(result.status, 'needs-attention');
    assert.match(result.reason, /partly changed; do not reapply/);
    assert.doesNotMatch(result.reason, /working tree is unchanged/);
    assert.equal(read(repo, 'collision.txt'), 'upstream tracked\n');
    assert.equal(read(repo, 'restored.txt'), 'restorable untracked\n');
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
    assert.match((await restoreRebaseStash(repo, stash, baseOptions(repo))).reason, /unexpectedly dirty/);
  });
});

test('a pending Git operation is refused and the stash is left untouched', async () => {
  await withRepo('pending', { 'a.txt': 'A\n', 's.txt': 's\n' }, async ({ repo }) => {
    write(repo, 's.txt', 'stashed\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    const main = branchName(repo);

    git(repo, ['checkout', '-b', 'other']);
    write(repo, 'a.txt', 'B\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'other']);
    git(repo, ['checkout', main]);
    write(repo, 'a.txt', 'C\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'main']);
    tryGit(repo, ['merge', 'other']); // leaves MERGE_HEAD + an unmerged conflict
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, { branch: main }));

    assert.equal(result.status, 'needs-attention');
    assert.equal(result.restored, false);
    assert.equal(result.indexPreserved, false);
    assert.match(result.reason, /in progress|conflict/i);
    assert.equal(head(repo), before);
    assert.equal(read(repo, 's.txt'), 's\n', 'the stash was not applied');
    assert.ok(stashRetained(repo, stash));
  });
});

test('an unexpectedly dirty working tree is refused before the stash is applied', async () => {
  await withRepo('dirty', { 'a.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'local\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'someone else is editing\n'); // unexpected dirt
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo));

    assert.equal(result.status, 'needs-attention');
    assert.equal(result.restored, false);
    assert.match(result.reason, /dirty/i);
    assert.equal(read(repo, 'a.txt'), 'someone else is editing\n');
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
  });
});

test('concurrent edits during conflict resolution are detected and nothing is overwritten', async () => {
  await withRepo('concurrent', { 'a.txt': 'l1\nl2\nl3\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'l1\nLOCAL\nl3\n'); // unstaged local work
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'l1\nUPSTREAM\nl3\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rebased branch edit']);
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, {
      resolveConflicts: async () => {
        fssync.appendFileSync(path.join(repo, 'a.txt'), 'USER EDIT\n'); // mutate during resolution
        return { resolved: true, reason: 'merged', files: [{ path: 'a.txt', content: 'l1\nMERGED\nl3\n', confidence: 'high', reason: 'merge' }] };
      }
    }));

    assert.equal(result.status, 'needs-attention');
    assert.equal(result.restored, false);
    assert.match(result.reason, /changed/i);
    assert.deepEqual(result.conflicts, ['a.txt']);
    assert.match(read(repo, 'a.txt'), /USER EDIT/);
    assert.doesNotMatch(read(repo, 'a.txt'), /MERGED/);
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
  });
});

test('a context-supported stash modify/delete conflict restores autonomously', async () => {
  await withRepo('unsupported', { 'a.txt': 'l1\nl2\nl3\n' }, async ({ repo }) => {
    git(repo, ['rm', 'a.txt']); // staged deletion
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'l1\nHEAD\nl3\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rebased branch edit']);
    const before = head(repo);

    let called = false;
    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, {
      resolveConflicts: async (conflicts) => {
        called = true;
        assert.equal(conflicts[0].theirs, null);
        return { resolved: true, reason: 'The local deletion is still intended', files: [{ path: 'a.txt', content: null, confidence: 'high', reason: 'Remove obsolete file' }] };
      }
    }));

    assert.equal(called, true);
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(result.restored, true);
    assert.equal(fssync.existsSync(path.join(repo, 'a.txt')), false);
    assert.equal(git(repo, ['ls-files', '--unmerged']), '');
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash), 'recovery copy remains available');
  });
});

test('a low-confidence or marker-bearing resolution is rejected and conflicts are left in place', async () => {
  await withRepo('lowconf', { 'a.txt': 'l1\nl2\nl3\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'l1\nLOCAL\nl3\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'l1\nUPSTREAM\nl3\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rebased branch edit']);
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, {
      resolveConflicts: async () => ({ resolved: true, reason: 'guess', files: [{ path: 'a.txt', content: 'l1\nX\nl3\n', confidence: 'low', reason: 'guess' }] })
    }));

    assert.equal(result.status, 'needs-attention');
    assert.equal(result.restored, false);
    assert.deepEqual(result.conflicts, ['a.txt']);
    assert.match(read(repo, 'a.txt'), /<<<<<<</);
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
  });
});

test('an unknown or malformed stash hash is refused without touching the repository', async () => {
  await withRepo('badhash', { 'a.txt': 'base\n' }, async ({ repo }) => {
    const before = head(repo);
    const malformed = await restoreRebaseStash(repo, 'not-a-hash', baseOptions(repo));
    assert.equal(malformed.status, 'needs-attention');
    assert.equal(malformed.restored, false);

    const missing = await restoreRebaseStash(repo, '0'.repeat(40), baseOptions(repo));
    assert.equal(missing.status, 'needs-attention');
    assert.equal(missing.restored, false);
    assert.match(missing.reason, /could not be found|not a valid/i);
    assert.equal(head(repo), before);
    assert.equal(porcelain(repo).trim(), '');
  });
});

test('being on the wrong branch is refused and the stash is left untouched', async () => {
  await withRepo('wrongbranch', { 'a.txt': 'base\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'local\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    const before = head(repo);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, { branch: 'some-other-branch' }));

    assert.equal(result.status, 'needs-attention');
    assert.equal(result.restored, false);
    assert.match(result.reason, /not the expected/i);
    assert.equal(porcelain(repo).trim(), '');
    assert.equal(head(repo), before);
    assert.ok(stashRetained(repo, stash));
  });
});

test('CMSIS-Dev chat-diagnostics writes during stash conflict resolution do not abort restoration', async () => {
  await withRepo('diagnostics-stash', { 'a.txt': 'l1\nl2\nl3\n' }, async ({ repo }) => {
    write(repo, 'a.txt', 'l1\nLOCAL\nl3\n');
    const stash = createRetainedStash(repo);
    git(repo, ['reset', '--hard']);
    write(repo, 'a.txt', 'l1\nUPSTREAM\nl3\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rebased branch edit']);

    const result = await restoreRebaseStash(repo, stash, baseOptions(repo, {
      resolveConflicts: async () => {
        const diagDir = path.join(repo, '.cmsis-dev', 'chat-diagnostics');
        fssync.mkdirSync(diagDir, { recursive: true });
        fssync.writeFileSync(path.join(diagDir, 'conversations.json'), '{"sessions":1}\n');
        return {
          resolved: true,
          reason: 'Keep both edits',
          files: [{ path: 'a.txt', content: 'l1\nUPSTREAM\nLOCAL\nl3\n', confidence: 'high', reason: 'Combine lines' }]
        };
      }
    }));

    assert.equal(result.status, 'completed', result.reason);
    assert.equal(result.restored, true);
    assert.equal(read(repo, 'a.txt'), 'l1\nUPSTREAM\nLOCAL\nl3\n');
    assert.ok(stashRetained(repo, stash));
  });
});
