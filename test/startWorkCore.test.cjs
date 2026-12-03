const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseIssuesInput,
  buildIssueBranchName,
  buildWorkInstructions,
  slugify
} = require('../out/workflows/startWorkCore');

test('parseIssuesInput classifies issue URLs, #number, owner/repo#number, bare numbers, references, and invalid tokens', () => {
  const parsed = parseIssuesInput('123 #123 #77 org/repo#45 https://github.com/org/repo/issues/45 https://example.com/ref bad-token #0 org/repo#0 https://github.com/../evil/issues/1 https://github.com/org/repo/issues/0');
  assert.deepEqual(parsed.issues.map((issue) => issue.kind), ['issueNumber', 'issueNumber', 'issueUrl']);
  assert.deepEqual(parsed.issues.map((issue) => issue.number), [123, 77, 45]);
  assert.deepEqual(parsed.references, ['https://example.com/ref']);
  assert.deepEqual(parsed.invalid, ['bad-token', '#0', 'org/repo#0', 'https://github.com/../evil/issues/1', 'https://github.com/org/repo/issues/0']);
});

test('issue links with comment fragments or query strings remain primary issue inputs', () => {
  const parsed = parseIssuesInput('https://github.com/org/repo/issues/45#issuecomment-1 https://github.com/org/repo/issues/46?notification_referrer_id=1');
  assert.deepEqual(parsed.issues.map((issue) => issue.number), [45, 46]);
  assert.deepEqual(parsed.references, []);
  assert.deepEqual(parsed.invalid, []);
});

test('branch names retain issue numbers and use the first issue to coordinate cross-repo work', () => {
  const primary = { owner: 'Org', repo: 'Repo', number: 45, title: 'Fix startup!' };
  const secondary = { owner: 'org', repo: 'repo', number: 46, title: 'Secondary issue' };
  assert.equal(buildIssueBranchName([primary]), 'issue/45-fix-startup');
  assert.equal(buildIssueBranchName([primary, secondary]), 'issues/45-46-fix-startup');
  assert.equal(buildIssueBranchName([primary], true), 'issue/org/repo/45-fix-startup');
  assert.equal(buildIssueBranchName([primary, { ...secondary, repo: 'another' }]), 'issue/org/repo/45-fix-startup');
  assert.equal(buildIssueBranchName([{ ...primary, title: 'x'.repeat(80) }, secondary]), `issues/45-46-${'x'.repeat(48)}`);
});

test('work instructions include issue and reference context', () => {
  const instructions = buildWorkInstructions(
    'work/repo-45',
    [{ owner: 'org', repo: 'repo', number: 45, title: 'Start work', url: 'https://github.com/org/repo/issues/45', body: 'Issue body' }],
    ['https://example.com/ref']
  );

  assert.match(instructions, /Work on branch "work\/repo-45"/);
  assert.match(instructions, /org\/repo#45: Start work/);
  assert.match(instructions, /https:\/\/example.com\/ref/);
  assert.match(instructions, /Issue body/);
});

test('slugify removes punctuation and collapses separators', () => {
  assert.equal(slugify(' Fix: Start Work!!! 123 '), 'fix-start-work-123');
  assert.equal(slugify('---'), 'work-item');
});
