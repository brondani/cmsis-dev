const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fssync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { runAutoRebase } = require('../out/autoRebaseCore');

const BASE = path.join(os.tmpdir(), 'cmsis-dev-autorebase-test-tmp');

function git(cwd, args) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function tryGit(cwd, args) {
  try { return git(cwd, args); } catch { return undefined; }
}

function configure(repo) {
  git(repo, ['config', 'user.email', 'auto-rebase@example.invalid']);
  git(repo, ['config', 'user.name', 'Auto Rebase']);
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

function backupRefs(repo) {
  return git(repo, ['for-each-ref', '--format=%(refname)', 'refs/cmsis-dev/auto-rebase/'])
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function rebaseInProgress(repo) {
  return fssync.existsSync(path.join(repo, '.git', 'rebase-merge')) || fssync.existsSync(path.join(repo, '.git', 'rebase-apply'));
}

// Builds a remote repository and a local clone whose origin points at it.
async function withRepos(name, baseContent, fn, defaultBranch = 'main') {
  const dir = path.join(BASE, `${name}-${randomBytes(4).toString('hex')}`);
  const remote = path.join(dir, 'remote');
  const local = path.join(dir, 'local');
  await fs.mkdir(remote, { recursive: true });
  git(remote, ['init']);
  configure(remote);
  git(remote, ['checkout', '-b', defaultBranch]);
  for (const [rel, content] of Object.entries(baseContent)) write(remote, rel, content);
  git(remote, ['add', '.']);
  git(remote, ['commit', '-m', 'base']);
  git(dir, ['clone', '--config', 'core.autocrlf=false', remote, 'local']);
  configure(local);
  try {
    await fn({ dir, remote, local });
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const noopResolver = async () => { throw new Error('resolveConflicts should not have been called.'); };

for (const phase of ['checkout', 'replay']) {
  test(`Auto Rebase blocks an ignored-file collision during ${phase}`, async () => {
    await withRepos(`ignored-${phase}`, { '.gitignore': '/local.txt\n', 'base.txt': 'base\n' }, async ({ remote, local }) => {
      if (phase === 'replay') {
        write(local, 'local.txt', 'tracked briefly\n');
        git(local, ['add', '-f', 'local.txt']);
        git(local, ['commit', '-m', 'Add local.txt']);
        git(local, ['rm', 'local.txt']);
        git(local, ['commit', '-m', 'Remove local.txt']);
      }
      const upstreamFile = phase === 'checkout' ? 'local.txt' : 'upstream.txt';
      write(remote, upstreamFile, 'upstream\n');
      git(remote, ['add', '-f', upstreamFile]);
      git(remote, ['commit', '-m', 'Upstream update']);
      write(local, 'local.txt', 'ignored local work\n');
      const originalHead = head(local);

      await assert.rejects(runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }),
        /could overwrite untracked work at "local\.txt"/);

      assert.equal(read(local, 'local.txt'), 'ignored local work\n');
      assert.equal(head(local), originalHead);
      assert.deepEqual(backupRefs(local), []);
      assert.equal(rebaseInProgress(local), false);
    });
  });
}

test('fresh fetch with no conflict rebases cleanly and keeps a backup of the original HEAD', async () => {
  await withRepos('clean', { 'file.txt': 'line1\nline2\nline3\n' }, async ({ remote, local }) => {
    write(local, 'local.txt', 'local feature\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local feature']);
    const originalHead = head(local);
    write(remote, 'upstream.txt', 'upstream feature\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream feature']);
    const upstreamHead = head(remote);

    let beforeWriteCalls = 0;
    let resolverCalled = false;
    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => { resolverCalled = true; return undefined; },
      beforeWrite: () => { beforeWriteCalls++; }
    });

    assert.equal(resolverCalled, false);
    assert.equal(beforeWriteCalls, 1);
    assert.equal(result.status, 'completed');
    assert.equal(result.branch, 'main');
    assert.equal(result.originalHead, originalHead);
    assert.equal(result.upstreamHead, upstreamHead);
    assert.equal(result.upstreamBranch, 'main');
    assert.deepEqual(result.conflicts, []);
    assert.match(result.backupRef, /^refs\/cmsis-dev\/auto-rebase\/main-/);
    assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
    assert.equal(rebaseInProgress(local), false);
    assert.notEqual(head(local), originalHead);
    assert.notEqual(tryGit(local, ['merge-base', '--is-ancestor', upstreamHead, 'HEAD']), undefined);
    assert.equal(read(local, 'local.txt'), 'local feature\n');
    assert.equal(read(local, 'upstream.txt'), 'upstream feature\n');
  });
});

for (const defaultBranch of ['develop', 'release/stable']) {
  test(`rebases onto advertised default ${defaultBranch} without a main branch`, async () => {
    await withRepos('default-branch', { 'base.txt': 'base\n' }, async ({ remote, local }) => {
      git(local, ['checkout', '-b', 'feature']);
      write(local, 'local.txt', 'local feature\n');
      git(local, ['add', '.']); git(local, ['commit', '-m', 'Local feature']);
      const originalHead = head(local);
      write(remote, 'upstream.txt', 'upstream feature\n');
      git(remote, ['add', '.']); git(remote, ['commit', '-m', 'Upstream feature']);
      const upstreamHead = head(remote);
      const statuses = [];
      const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver, onStatus: (message) => statuses.push(message) });
      assert.equal(result.status, 'completed');
      assert.equal(result.branch, 'feature');
      assert.equal(result.upstreamBranch, defaultBranch);
      assert.equal(result.upstreamHead, upstreamHead);
      assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
      assert.notEqual(tryGit(local, ['merge-base', '--is-ancestor', upstreamHead, 'HEAD']), undefined);
      assert.equal(read(local, 'local.txt'), 'local feature\n');
      assert.equal(read(local, 'upstream.txt'), 'upstream feature\n');
      assert.ok(statuses.includes(`Fetching origin/${defaultBranch}`));
      assert.equal(git(local, ['status', '--porcelain']), '');
    }, defaultBranch);
  });
}

test('live default develop overrides existing main and stale local origin/HEAD', async () => {
  await withRepos('changed-default', { 'base.txt': 'base\n' }, async ({ remote, local }) => {
    git(local, ['checkout', '-b', 'feature']);
    git(remote, ['checkout', '-b', 'develop']);
    write(remote, 'develop.txt', 'develop update\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'Advance develop']);
    assert.equal(git(local, ['symbolic-ref', 'refs/remotes/origin/HEAD']).trim(), 'refs/remotes/origin/main');
    const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
    assert.equal(result.status, 'completed');
    assert.equal(result.upstreamBranch, 'develop');
    assert.equal(result.upstreamHead, head(remote));
    assert.equal(head(local), head(remote));
    assert.equal(read(local, 'develop.txt'), 'develop update\n');
    const unchanged = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
    assert.equal(unchanged.upstreamBranch, 'develop');
    assert.equal(unchanged.backupRef, '');
  });
});

for (const fallback of ['main', 'master']) {
  test(`falls back to existing ${fallback} only when remote HEAD is not advertised`, async () => {
    await withRepos('unadvertised-default', { 'base.txt': 'base\n' }, async ({ remote, local }) => {
      git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/missing']);
      const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
      assert.equal(result.status, 'completed');
      assert.equal(result.upstreamBranch, fallback);
      assert.equal(result.backupRef, '');
    }, fallback);
  });
}

test('missing remote default with no main/master fails without rewriting the branch', async () => {
  await withRepos('unknown-default', { 'base.txt': 'base\n' }, async ({ remote, local }) => {
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/missing']);
    const originalHead = head(local);
    await assert.rejects(runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }), /Could not determine the default branch/);
    assert.equal(head(local), originalHead);
    assert.deepEqual(backupRefs(local), []);
    assert.equal(rebaseInProgress(local), false);
  }, 'develop');
});

test('remote discovery errors are not masked by a cached main branch', async () => {
  await withRepos('unreachable-default', { 'base.txt': 'base\n' }, async ({ local, dir }) => {
    git(local, ['remote', 'set-url', 'origin', path.join(dir, 'missing-remote')]);
    const originalHead = head(local);
    await assert.rejects(runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }), /Could not resolve the default branch/);
    assert.equal(head(local), originalHead);
    assert.deepEqual(backupRefs(local), []);
  });
});

test('already up to date returns completed without rewriting or creating a backup', async () => {
  await withRepos('uptodate', { 'file.txt': 'line1\n' }, async ({ local }) => {
    const originalHead = head(local);
    const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
    assert.equal(result.status, 'completed');
    assert.equal(result.backupRef, '');
    assert.equal(head(local), originalHead);
    assert.deepEqual(backupRefs(local), []);
  });
});

test('high-confidence modify/modify conflict is auto-resolved and the rebase continues to completion', async () => {
  await withRepos('resolve', { 'file.txt': 'line1\nline2\nline3\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'line1\nLOCAL\nline3\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    const originalHead = head(local);
    write(remote, 'file.txt', 'line1\nUPSTREAM\nline3\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    let seen;
    const resolved = 'line1\nUPSTREAM+LOCAL\nline3\n';
    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async (conflicts, context) => {
        seen = { conflicts, context };
        return {
          resolved: true,
          reason: 'Merged both edits.',
          files: [{ path: 'file.txt', content: resolved, confidence: 'high', reason: 'Keep both lines.' }]
        };
      }
    });

    assert.ok(seen, 'resolver was called');
    assert.equal(seen.conflicts.length, 1);
    const conflict = seen.conflicts[0];
    assert.equal(conflict.path, 'file.txt');
    assert.match(conflict.base, /line2/);
    assert.match(conflict.ours, /UPSTREAM/); // stage 2: replay base (fetched main)
    assert.match(conflict.theirs, /LOCAL/);  // stage 3: commit being replayed
    assert.match(conflict.current, /<<<<<<</);
    assert.equal(seen.context.branch, 'main');
    assert.equal(seen.context.upstreamBranch, 'main');
    assert.equal(seen.context.originalHead, originalHead);

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.conflicts, ['file.txt']);
    assert.equal(rebaseInProgress(local), false);
    assert.equal(read(local, 'file.txt'), resolved);
    assert.equal(git(local, ['show', 'HEAD:file.txt']), resolved);
    assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
  });
});

test('an undefined or invalid resolution leaves the rebase pending with conflicts untouched', async () => {
  await withRepos('pending', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    const originalHead = head(local);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', { resolveConflicts: async () => undefined });
    assert.equal(result.status, 'needs-attention');
    assert.ok(result.reason && result.reason.length > 0);
    assert.deepEqual(result.conflicts, ['file.txt']);
    assert.equal(rebaseInProgress(local), true);
    assert.match(read(local, 'file.txt'), /<<<<<<</);
    assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
    assert.match(result.backupRef, /^refs\/cmsis-dev\/auto-rebase\//);
  });
});

test('a not-confident resolution is rejected and the conflicts are left for chat', async () => {
  await withRepos('lowconf', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => ({
        resolved: true,
        reason: 'unsure',
        files: [{ path: 'file.txt', content: 'a\nX\nc\n', confidence: 'low', reason: 'guess' }]
      })
    });
    assert.equal(result.status, 'needs-attention');
    assert.equal(rebaseInProgress(local), true);
    assert.match(read(local, 'file.txt'), /<<<<<<</);
  });
});

test('a resolution still containing conflict markers is rejected', async () => {
  await withRepos('markers', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => ({
        resolved: true,
        reason: 'merged',
        files: [{ path: 'file.txt', content: 'a\n<<<<<<< HEAD\nX\n=======\nY\n>>>>>>> t\nc\n', confidence: 'high', reason: 'keep' }]
      })
    });
    assert.equal(result.status, 'needs-attention');
    assert.equal(rebaseInProgress(local), true);
  });
});

for (const addAdd of [false, true]) {
  test(`null content cannot delete a ${addAdd ? 'newly added' : 'modified'} file when neither side deleted it`, async () => {
    await withRepos(`reject-null-${addAdd}`, { 'base.txt': 'base\n' }, async ({ remote, local }) => {
      if (!addAdd) {
        write(remote, 'file.txt', 'original\n');
        git(remote, ['add', '.']); git(remote, ['commit', '-m', 'Add original']);
        git(local, ['pull', '--ff-only']);
      }
      write(local, 'file.txt', 'local\n');
      git(local, ['add', '.']); git(local, ['commit', '-m', 'Local change']);
      write(remote, 'file.txt', 'upstream\n');
      git(remote, ['add', '.']); git(remote, ['commit', '-m', 'Upstream change']);
      const result = await runAutoRebase(local, 'origin', { resolveConflicts: async () => ({
        resolved: true, reason: 'Invalid deletion', files: [{ path: 'file.txt', content: null, confidence: 'high', reason: 'Delete' }]
      }) });
      assert.equal(result.status, 'needs-attention');
      assert.match(result.reason, /invalid/);
      assert.equal(rebaseInProgress(local), true);
      assert.match(read(local, 'file.txt'), /<<<<<<</);
    });
  });
}

test('concurrent edits to a file named __proto__ during resolution are detected and not overwritten', async () => {
  await withRepos('race-worktree', { ['__proto__']: 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, '__proto__', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    write(remote, '__proto__', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => {
        fssync.appendFileSync(path.join(local, '__proto__'), 'USER EDIT\n');
        return { resolved: true, reason: 'merged', files: [{ path: '__proto__', content: 'a\nMERGED\nc\n', confidence: 'high', reason: 'merge' }] };
      }
    });
    assert.equal(result.status, 'needs-attention');
    assert.match(result.reason, /changed/i);
    assert.equal(rebaseInProgress(local), true);
    assert.match(read(local, '__proto__'), /USER EDIT/);
    assert.doesNotMatch(read(local, '__proto__'), /MERGED/);
  });
});

test('concurrent index changes during resolution are detected', async () => {
  await withRepos('race-index', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => {
        write(local, 'sneaky.txt', 'staged behind the scenes\n');
        git(local, ['add', 'sneaky.txt']);
        return { resolved: true, reason: 'merged', files: [{ path: 'file.txt', content: 'a\nMERGED\nc\n', confidence: 'high', reason: 'merge' }] };
      }
    });
    assert.equal(result.status, 'needs-attention');
    assert.equal(rebaseInProgress(local), true);
    assert.doesNotMatch(tryGit(local, ['show', 'HEAD:file.txt']) ?? '', /MERGED/);
  });
});

test('file/directory conflicts return needs-attention instead of throwing filesystem errors', async () => {
  await withRepos('file-dir-conflict', { 'item': 'original file\n' }, async ({ remote, local }) => {
    write(local, 'item', 'modified file\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'modify item']);
    git(remote, ['rm', 'item']);
    fssync.mkdirSync(path.join(remote, 'item'), { recursive: true });
    write(remote, 'item/child.txt', 'nested child\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'replace item with directory']);

    const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
    assert.equal(result.status, 'needs-attention');
    assert.equal(rebaseInProgress(local), true);
  });
});

test('CMSIS-Dev chat-diagnostics writes during conflict resolution do not invalidate rebase resolution', async () => {
  await withRepos('diagnostics-ignore', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', {
      resolveConflicts: async () => {
        const diagDir = path.join(local, '.cmsis-dev', 'chat-diagnostics');
        fssync.mkdirSync(diagDir, { recursive: true });
        fssync.writeFileSync(path.join(diagDir, 'conversations.json'), '{"sessions":1}\n');
        return {
          resolved: true,
          reason: 'Preserve both changes',
          files: [{ path: 'file.txt', content: 'a\nUPSTREAM\nLOCAL\nc\n', confidence: 'high', reason: 'Keep both lines' }]
        };
      }
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(rebaseInProgress(local), false);
    assert.equal(read(local, 'file.txt'), 'a\nUPSTREAM\nLOCAL\nc\n');
  });
});

test('context-supported modify/delete conflict is resolved without Chat', async () => {
  await withRepos('addremove', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    // Local deletes the file; upstream modifies it -> delete/modify, not modify/modify.
    git(local, ['rm', 'file.txt']); git(local, ['commit', '-m', 'local delete']);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    const result = await runAutoRebase(local, 'origin', { resolveConflicts: async (conflicts) => {
      assert.equal(conflicts[0].theirs, null);
      assert.match(conflicts[0].ours, /UPSTREAM/);
      return { resolved: true, reason: 'The feature removes this obsolete file', files: [{ path: 'file.txt', content: null, confidence: 'high', reason: 'Deletion remains required' }] };
    } });
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(rebaseInProgress(local), false);
    assert.equal(fssync.existsSync(path.join(local, 'file.txt')), false);
    assert.equal(git(local, ['status', '--porcelain']), '');
  });
});

test('context-supported add/add conflict preserves both contributions', async () => {
  await withRepos('addadd', { 'base.txt': 'base\n' }, async ({ remote, local }) => {
    write(local, 'new.txt', 'local\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local addition']);
    write(remote, 'new.txt', 'upstream\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream addition']);
    const result = await runAutoRebase(local, 'origin', { resolveConflicts: async (conflicts) => {
      assert.equal(conflicts[0].base, null);
      return { resolved: true, reason: 'Both contributions required', files: [{ path: 'new.txt', content: 'upstream\nlocal\n', confidence: 'high', reason: 'Combine independent additions' }] };
    } });
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(read(local, 'new.txt'), 'upstream\nlocal\n');
    assert.equal(rebaseInProgress(local), false);
  });
});

for (const failContinuation of [false, true]) {
  test(`a conflict-free paused rebase ${failContinuation ? 'stops after a failed no-progress continuation' : 'continues automatically'}`, async () => {
    await withRepos(`paused-${failContinuation}`, { 'base.txt': 'base\n' }, async ({ remote, local }) => {
      write(local, 'local.txt', 'local work\n');
      git(local, ['add', '.']); git(local, ['commit', '-m', 'Local work']);
      write(remote, 'upstream.txt', 'upstream work\n');
      git(remote, ['add', '.']); git(remote, ['commit', '-m', 'Upstream work']);
      const gitCore = require('../out/localGitCore');
      const originalRun = gitCore.runGitCommand;
      let continuations = 0;
      gitCore.runGitCommand = async (root, args, options) => {
        if (args.includes('--rebase-merges')) {
          return originalRun(root, [...args.slice(0, -1), '--exec', 'false', args.at(-1)], options);
        }
        if (args.includes('rebase') && args.includes('--continue')) {
          continuations++;
          if (failContinuation) throw new Error('Simulated continuation failure');
        }
        return originalRun(root, args, options);
      };
      try {
        const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
        assert.equal(continuations, 1);
        assert.deepEqual(result.conflicts, []);
        assert.equal(result.status, failContinuation ? 'needs-attention' : 'completed', result.reason);
        assert.equal(rebaseInProgress(local), failContinuation);
        assert.equal(read(local, 'local.txt'), 'local work\n');
        assert.equal(read(local, 'upstream.txt'), 'upstream work\n');
        if (failContinuation) assert.match(result.reason, /Simulated continuation failure/);
      } finally {
        gitCore.runGitCommand = originalRun;
      }
    });
  });
}

test('rejects an unconfigured remote before creating a backup', async () => {
  await withRepos('badremote', { 'file.txt': 'a\n' }, async ({ local }) => {
    await assert.rejects(
      runAutoRebase(local, 'does-not-exist', { resolveConflicts: noopResolver }),
      /not a configured Git remote/
    );
    assert.deepEqual(backupRefs(local), []);
  });
});

test('rejects a dirty working tree before any writes', async () => {
  await withRepos('dirty', { 'file.txt': 'a\n' }, async ({ local }) => {
    write(local, 'file.txt', 'dirty\n');
    await assert.rejects(
      runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }),
      /fully clean working tree/
    );
    assert.deepEqual(backupRefs(local), []);
  });
});

test('rejects a detached HEAD', async () => {
  await withRepos('detached', { 'file.txt': 'a\n' }, async ({ local }) => {
    git(local, ['checkout', '--detach', 'HEAD']);
    await assert.rejects(
      runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }),
      /detached HEAD/
    );
  });
});

test('rejects a repository with an in-progress operation', async () => {
  await withRepos('preexisting', { 'file.txt': 'A\n' }, async ({ local }) => {
    git(local, ['checkout', '-b', 'other']);
    write(local, 'file.txt', 'B\n'); git(local, ['add', '.']); git(local, ['commit', '-m', 'other']);
    git(local, ['checkout', 'main']);
    write(local, 'file.txt', 'C\n'); git(local, ['add', '.']); git(local, ['commit', '-m', 'main']);
    tryGit(local, ['merge', 'other']); // leaves MERGE_HEAD + unmerged conflict
    await assert.rejects(
      runAutoRebase(local, 'origin', { resolveConflicts: noopResolver }),
      /Finish the current Git operation|Resolve all Git conflicts/
    );
  });
});

test('cancellation before writing preserves the in-progress rebase and backup', async () => {
  await withRepos('cancel', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    const originalHead = head(local);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    let cancel = false;
    const result = await runAutoRebase(local, 'origin', {
      isCancellationRequested: () => cancel,
      resolveConflicts: async () => {
        cancel = true; // cancel takes effect at the pre-write check
        return { resolved: true, reason: 'merged', files: [{ path: 'file.txt', content: 'a\nMERGED\nc\n', confidence: 'high', reason: 'merge' }] };
      }
    });
    assert.equal(result.status, 'needs-attention');
    assert.match(result.reason, /cancel/i);
    assert.equal(rebaseInProgress(local), true);
    assert.match(read(local, 'file.txt'), /<<<<<<</);
    assert.doesNotMatch(read(local, 'file.txt'), /MERGED/);
    assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
  });
});

test('a throwing resolver propagates while preserving the rebase and backup', async () => {
  await withRepos('throw', { 'file.txt': 'a\nb\nc\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'a\nLOCAL\nc\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local edit']);
    const originalHead = head(local);
    write(remote, 'file.txt', 'a\nUPSTREAM\nc\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream edit']);

    await assert.rejects(
      runAutoRebase(local, 'origin', { resolveConflicts: async () => { throw new Error('resolver boom'); } }),
      /resolver boom/
    );
    assert.equal(rebaseInProgress(local), true);
    assert.match(read(local, 'file.txt'), /<<<<<<</);
    const refs = backupRefs(local);
    assert.equal(refs.length, 1);
    assert.equal(git(local, ['rev-parse', refs[0]]).trim(), originalHead);
  });
});

test('patch-equivalent and intentionally empty commits are retained rather than silently dropped', async () => {
  await withRepos('empty', { 'file.txt': 'base\n' }, async ({ remote, local }) => {
    write(local, 'file.txt', 'shared change\n');
    git(local, ['add', '.']); git(local, ['commit', '-m', 'local shared change']);
    git(local, ['commit', '--allow-empty', '-m', 'intentional checkpoint']);
    const originalHead = head(local);
    write(remote, 'file.txt', 'shared change\n');
    git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream shared change']);
    const upstream = head(remote);
    const result = await runAutoRebase(local, 'origin', { resolveConflicts: noopResolver });
    assert.equal(result.status, 'completed');
    assert.equal(git(local, ['rev-list', '--count', `${upstream}..HEAD`]).trim(), '2');
    assert.equal(git(local, ['log', '--format=%s', `${upstream}..HEAD`]).trim(), 'intentional checkpoint\nlocal shared change');
    assert.equal(git(local, ['rev-parse', result.backupRef]).trim(), originalHead);
  });
});

for (const change of ['tracked', 'untracked', 'binary']) {
  test(`unrelated ${change} changes during model resolution are preserved and stop continuation`, async () => {
    await withRepos(`race-${change}`, { 'file.txt': 'base\n', 'other.txt': 'original\n' }, async ({ remote, local }) => {
      write(local, 'file.txt', 'local\n');
      git(local, ['add', '.']); git(local, ['commit', '-m', 'local']);
      write(remote, 'file.txt', 'upstream\n');
      git(remote, ['add', '.']); git(remote, ['commit', '-m', 'upstream']);
      const result = await runAutoRebase(local, 'origin', {
        resolveConflicts: async () => {
          write(local, change === 'untracked' ? 'new.txt' : 'other.txt', change === 'binary' ? Buffer.from([0, 0xff, 0]) : 'user edit\n');
          return { resolved: true, reason: 'Merge both', files: [{ path: 'file.txt', content: 'upstream+local\n', confidence: 'high', reason: 'Keep both' }] };
        }
      });
      assert.equal(result.status, 'needs-attention');
      assert.match(result.reason, /changed/i);
      assert.match(read(local, 'file.txt'), /<<<<<<</);
      assert.equal(rebaseInProgress(local), true);
      if (change === 'binary') assert.deepEqual(fssync.readFileSync(path.join(local, 'other.txt')), Buffer.from([0, 0xff, 0]));
      else assert.equal(read(local, change === 'untracked' ? 'new.txt' : 'other.txt'), 'user edit\n');
    });
  });
}
