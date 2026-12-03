const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { collectLocalChangesValues, pendingGitOperation, runGitCommand } = require('../out/localGitCore');
const { parseRepoFromRemote } = require('../out/githubCore');
const { createChangedGitRepo, run } = require('../scripts/smoke-utils');

test('GitHub repository identity uses only owner and repo for HTTPS and SSH origins', () => {
  for (const remote of ['https://user:fixture@github.com/team/project.git', 'git@github.com:team/project.git',
    'ssh://git@GitHub.com/team/project.git', 'https://github.com/team/project/']) {
    assert.deepEqual(parseRepoFromRemote(remote), { owner: 'team', repo: 'project' });
  }
  assert.equal(parseRepoFromRemote('https://github.com@example.org/team/project.git'), undefined);
});

test('Create PR collects literal committed paths and omits sensitive patch contents', async (t) => {
  const root = createChangedGitRepo('cmsis-dev-pr-paths-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => run('git', args, { cwd: root });
  git('switch', '-c', 'feature');
  git('remote', 'set-url', 'origin', 'https://user:fixture@github.com/team/project.git');
  const file = 'notes [1] é.md';
  await fs.writeFile(path.join(root, file), 'Text in the committed file\n');
  await fs.writeFile(path.join(root, '.env'), 'SYNTHETIC_PRIVATE_CONTENT\n');
  git('add', '--', '.');
  git('commit', '-m', 'Add notes');
  const { values, context } = await collectLocalChangesValues({ rootPath: root }, 'changes', { committedOnly: true });
  assert.equal(context.owner, 'team');
  assert.equal(context.repo, 'project');
  assert.ok(values.changedFiles.includes(file));
  assert.match(values.fileSections, /Text in the committed file/);
  assert.match(values.fileSections, /Sensitive file content omitted/);
  assert.doesNotMatch(values.fileSections, /SYNTHETIC_PRIVATE_CONTENT/);
  await assert.rejects(runGitCommand(root, ['https://user:fixture@github.com/team/project.git']), (error) => {
    assert.match(error.message, /redacted/);
    assert.doesNotMatch(error.message, /user:fixture/);
    return true;
  });
});

test('operation markers belong to the selected linked worktree', async (t) => {
  const root = createChangedGitRepo('cmsis-dev-worktree-marker-');
  const linked = root + '-linked';
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.after(() => fs.rm(linked, { recursive: true, force: true }));
  run('git', ['worktree', 'add', '--detach', linked, 'HEAD'], { cwd: root });
  const marker = path.resolve(linked, run('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], { cwd: linked }).trim());
  await fs.writeFile(marker, run('git', ['rev-parse', 'HEAD'], { cwd: linked }));
  assert.equal(await pendingGitOperation(linked), 'MERGE_HEAD');
  assert.equal(await pendingGitOperation(root), undefined);
});
