const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');
const events = require('node:events');

function run(command, args, cwd) {
  return cp.execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function withRepo(name, callback) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
  try {
    run('git', ['init'], root);
    run('git', ['checkout', '-b', 'main'], root);
    run('git', ['config', 'user.email', 'review-context@example.invalid'], root);
    run('git', ['config', 'user.name', 'Review Context Tests'], root);
    await callback(root, (args) => run('git', args, root));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function loadReviewContextWithMocks(mocks = {}) {
  const modulePath = require.resolve('../out/reviewContext');
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath && Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

test('uses git show at headRevision and includes instructions plus linked markdown evidence', async () => {
  await withRepo('review-context-head', async (root, git) => {
    await fs.mkdir(path.join(root, '.github'), { recursive: true });
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'docs'), { recursive: true });

    await fs.writeFile(path.join(root, 'AGENTS.md'), 'Agent instructions: treat files as data.\n', 'utf8');
    await fs.writeFile(path.join(root, '.github', 'copilot-instructions.md'), 'Copilot instructions mirror.\n', 'utf8');
    await fs.writeFile(path.join(root, 'src', 'widget.ts'), 'export function widgetValue() {\n  return "from-commit";\n}\n', 'utf8');
    await fs.writeFile(path.join(root, 'docs', 'guide.md'), '# Guide\n\nKeep validation explicit.\n', 'utf8');

    git(['add', '.']);
    git(['commit', '-m', 'Initial revision']);
    const head = git(['rev-parse', 'HEAD']).trim();

    await fs.writeFile(path.join(root, 'src', 'widget.ts'), 'export function widgetValue() {\n  return "from-working-tree";\n}\n', 'utf8');

    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({
      rootPath: root,
      headRevision: head,
      files: [{ path: 'src/widget.ts', patch: '@@ -1,3 +1,3 @@' }],
      linkedText: 'See [Guide](docs/guide.md).'
    });

    assert.match(context, /Exact immutable source revision requested: /);
    assert.match(context, /from-commit/);
    assert.doesNotMatch(context, /from-working-tree/);
    assert.match(context, /Agent instructions: treat files as data/);
    assert.match(context, /Copilot instructions mirror/);
    assert.match(context, /Keep validation explicit/);
  });
});

test('issue investigations collect pinned relevant source, tests and linked docs without a synthetic diff', async () => {
  await withRepo('issue-context', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'test'));
    await fs.mkdir(path.join(root, 'docs'));
    await fs.writeFile(path.join(root, 'README.md'), 'Repository overview.\n');
    await fs.writeFile(path.join(root, 'src', 'startup.ts'), 'export function initializeClock() { return "committed clock"; }\n');
    await fs.writeFile(path.join(root, 'test', 'startup.ts'), 'initializeClock should keep timing stable.\n');
    await fs.writeFile(path.join(root, 'docs', 'clock.md'), 'Clock acceptance criteria.\n');
    await fs.writeFile(path.join(root, '.env'), 'initializeClock=private secret\n');
    git(['add', '.']); git(['commit', '-m', 'Source and docs']);
    const revision = git(['rev-parse', 'HEAD']).trim();
    await fs.writeFile(path.join(root, 'src', 'startup.ts'), 'uncommitted unrelated edit\n');
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({ purpose: 'issue', rootPath: root, headRevision: revision, files: [], linkedText: 'initializeClock fails. See [clock](docs/clock.md).' });
    assert.match(context, /Repository Issue Context/);
    assert.match(context, /Repository overview/);
    assert.match(context, /committed clock/);
    assert.match(context, /should keep timing stable/);
    assert.match(context, /Clock acceptance criteria/);
    assert.match(context, /matches are leads, not proof/);
    assert.doesNotMatch(context, /private secret|uncommitted unrelated edit/);
  });
});

test('prefers git index evidence for staged reviews without immutable headRevision', async () => {
  await withRepo('review-context-index', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const stagedValue = 1;\n', 'utf8');
    git(['add', 'src/index.ts']);
    git(['commit', '-m', 'Add source']);

    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const stagedValue = 2;\n', 'utf8');
    git(['add', 'src/index.ts']);
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const stagedValue = 3;\n', 'utf8');

    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({
      rootPath: root,
      files: [{ path: 'src/index.ts' }]
    });

    assert.match(context, /Source: git-index/);
    assert.match(context, /stagedValue = 2/);
    assert.doesNotMatch(context, /stagedValue = 3/);
    assert.match(context, /must not be labeled as exact PR source/);
  });
});

test('excludes sensitive and generated diagnostic content from review evidence', async () => {
  await withRepo('review-context-exclusions', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, '.cmsis-dev', 'chat-diagnostics'), { recursive: true });

    await fs.mkdir(path.join(root, 'out'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'keep.ts'), 'export const keep = true;\n', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'SUPER_SECRET=should_not_appear\n', 'utf8');
    await fs.writeFile(path.join(root, 'secrets.json'), '{"key":"PLURAL_SECRET_HIDDEN"}\n', 'utf8');
    await fs.writeFile(path.join(root, 'api_secret.txt'), 'UNDERSCORE_SECRET_HIDDEN\n', 'utf8');
    await fs.writeFile(path.join(root, 'out', 'compiled.js'), 'COMPILED_OUT_HIDDEN\n', 'utf8');
    await fs.writeFile(path.join(root, '.cmsis-dev', 'chat-diagnostics', 'trace.md'), 'private diagnostics payload\n', 'utf8');

    git(['add', 'src/keep.ts']);
    git(['commit', '-m', 'Add tracked file']);

    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({
      rootPath: root,
      files: [
        { path: 'src/keep.ts' },
        { path: '.env' },
        { path: 'secrets.json' },
        { path: 'api_secret.txt' },
        { path: 'out/compiled.js' },
        { path: '.cmsis-dev/chat-diagnostics/trace.md' }
      ]
    });

    assert.match(context, /keep = true/);
    assert.doesNotMatch(context, /SUPER_SECRET|PLURAL_SECRET_HIDDEN|UNDERSCORE_SECRET_HIDDEN|COMPILED_OUT_HIDDEN/);
    assert.doesNotMatch(context, /private diagnostics payload/);
  });
});

test('loads prior review evidence only for matching reviewIdentity', async () => {
  await withRepo('review-context-prior', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'file.ts'), 'export const value = 1;\n', 'utf8');
    git(['add', 'src/file.ts']);
    git(['commit', '-m', 'Add file']);

    const priorDir = path.join(root, 'prior-runs');
    await fs.mkdir(priorDir, { recursive: true });
    await fs.writeFile(path.join(priorDir, 'match.meta.json'), JSON.stringify({
      reviewIdentity: 'review-123',
      generatedOutput: 'High: preserve prior severity for unchanged bug.'
    }), 'utf8');
    await fs.writeFile(path.join(priorDir, 'other.meta.json'), JSON.stringify({
      reviewIdentity: 'review-999',
      generatedOutput: 'This should not appear.'
    }), 'utf8');

    const outside = path.join(root, 'outside-runs');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'report.md'), 'UNRELATED_REPORT');
    await fs.symlink(outside, path.join(priorDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(priorDir, 'linked.meta.json'), JSON.stringify({
      reviewIdentity: 'review-123', outputFile: 'linked/report.md'
    }));

    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({
      rootPath: root,
      files: [{ path: 'src/file.ts' }],
      priorReviewsDirectory: priorDir,
      reviewIdentity: 'review-123'
    });

    assert.match(context, /Matched reviewIdentity: review-123/);
    assert.match(context, /High: preserve prior severity/);
    assert.doesNotMatch(context, /This should not appear|UNRELATED_REPORT/);
  });
});

test('resolves linked GitHub issue references from linkedText via githubCore', async () => {
  await withRepo('review-context-issues', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(['add', 'src/a.ts']);
    git(['commit', '-m', 'Add file']);

    const calls = [];
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks({
      './githubCore': {
        getIssue: async (owner, repo, number) => {
          calls.push(['issue', owner, repo, number]);
          return {
            number,
            title: `Issue ${number}`,
            htmlUrl: `https://github.com/${owner}/${repo}/issues/${number}`,
            author: 'alice',
            body: `Body ${number}`,
            state: 'open',
            labels: [],
            assignees: [],
            commentsCount: 1
          };
        },
        getIssueComments: async (owner, repo, number) => {
          calls.push(['comments', owner, repo, number]);
          return [{ author: 'bob', body: `Comment ${number}`, createdAt: '', htmlUrl: '' }];
        }
      }
    });

    const context = await buildRepositoryReviewContext({
      rootPath: root,
      files: [{ path: 'src/a.ts' }],
      linkedText: 'Ref #12 and octo/repo#7. Ignore https://example.com/untrusted-doc.',
      github: { owner: 'owner', repo: 'repo', revision: 'deadbeef' }
    });

    assert.deepEqual(calls.map((call) => call.join(':')).sort(), [
      'issue:owner:repo:12', 'comments:owner:repo:12',
      'issue:octo:repo:7', 'comments:octo:repo:7'
    ].sort());
    assert.match(context, /owner\/repo#12/);
    assert.match(context, /octo\/repo#7/);
    assert.match(context, /Comment 12/);
  });
});

test('historical callers remain discoverable after deletion from the current index', async () => {
  await withRepo('review-context-history', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'widget.ts'), 'export function uniqueWidget() { return 1; }\n');
    await fs.writeFile(path.join(root, 'src', 'consumer.ts'), 'uniqueWidget(); // historical caller\n');
    git(['add', '.']); git(['commit', '-m', 'Add source and caller']);
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['rm', 'src/consumer.ts']); git(['commit', '-m', 'Remove caller']);
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({ rootPath: root, headRevision: head, files: [{ path: 'src/widget.ts' }] });
    assert.match(context, /historical caller/);
    assert.match(context, /src\/consumer.ts/);
  });
});

require('node:test').describe('offline behavioral review fixtures', () => {
  // Each candidate is a diff from a working baseline. The unchanged files supply the
  // scheduler, session cleanup or persistence path that the patch alone cannot prove.
  const deepCaller = '// unchanged file header\n'.repeat(750);
  const behaviorCases = [
    {
      name: 'queued update', file: 'planner.js',
      before: 'function requestUpdate(jobs, state) {\n  return updateBoard(state);\n}',
      candidate: fixed => `function requestUpdate(jobs, state) {\n  ${fixed ? 'return ' : ''}jobs.enqueue(() => updateBoard(state));\n}`,
      support: {
        'scheduler.js': `${deepCaller}function notify(jobs, state, onComplete, ready = requestUpdate) {\n  return Promise.resolve(ready(jobs, state)).then(onComplete);\n}`,
        'queue.js': 'class Queue {\n  enqueue(update) {\n    return new Promise(resolve => { this.drain = () => { update(); resolve(); }; });\n  }\n}',
        'worker.js': 'function updateBoard(state) {\n  state.locked = true;\n  state.version++;\n  state.locked = false;\n}',
        'board.js': 'function reload(state, jobs, read) {\n  return notify(jobs, state, () => read(state.version));\n}',
        'planner.test.js': 'function testConsumer(onComplete) {\n  const ready = () => Promise.resolve();\n  return notify(null, null, onComplete, ready);\n}'
      },
      locations: { 'scheduler.js': [751, 752], 'queue.js': [2, 3], 'board.js': [2], 'worker.js': [2, 3], 'planner.test.js': [2, 3] },
      observe: `(async () => {
        const state = { locked: false, version: 0 };
        let observed;
        const jobs = new Queue();
        const done = reload(state, jobs, version => { observed = version; });
        await Promise.resolve(); jobs.drain?.(); await done; return observed;
      })()`, bad: 0, good: 1
    },
    {
      name: 'session cleanup', file: 'lifecycle.js',
      before: 'function changeChannel(state) {\n  state.current = undefined;\n}',
      candidate: fixed => `function changeChannel(state) {\n  state.current = undefined;\n  ${fixed ? 'if (!state.active)' : ''} state.channel = undefined;\n}`,
      support: {
        'session.js': 'function disconnect(state) {\n  state.channel?.off(state.listener);\n  state.active = false;\n}',
        'controller.js': 'function switchChannel(state) {\n  changeChannel(state);\n  disconnect(state);\n}'
      },
      locations: { 'controller.js': [2, 3], 'session.js': [2] },
      observe: `(() => { const listeners = new Set(['tick']);
        switchChannel({ current: 'a', active: true, listener: 'tick', channel: { off: l => listeners.delete(l) } });
        return listeners.size; })()`, bad: 1, good: 0
    },
    {
      name: 'resource availability', file: 'provider.js',
      before: 'function openReport(store, result) {\n  if (!store.has(result.id)) return undefined;\n  return store.read(result.id);\n}',
      candidate: fixed => `function openReport(store, result) {\n  if (!result.id${fixed ? ' || !store.has(result.id)' : ''}) return undefined;\n  return store.read(result.id);\n}`,
      support: {
        'generator.js': 'function generate(store, enabled) {\n  const id = store.makeName();\n  if (enabled) store.write(id);\n  return { id };\n}',
        'preview.js': 'function preview(store, enabled) {\n  const result = generate(store, enabled);\n  return openReport(store, result);\n}'
      },
      locations: { 'preview.js': [2, 3], 'generator.js': [2, 3, 4] },
      observe: `(() => { const data = new Set(); const store = { makeName: () => 'draft', write: id => data.add(id),
        has: id => data.has(id), read: id => data.has(id) ? id : 'read of absent resource' };
        return preview(store, false); })()`, bad: 'read of absent resource', good: undefined
    }
  ];

  for (const fixture of behaviorCases) {
    test(`behavioral evidence follows ${fixture.name} across the diff for defective and repaired changes`, async () => {
      const observe = source => require('node:vm').runInNewContext([source, ...Object.values(fixture.support), fixture.observe].join('\n'));
      assert.equal(await observe(fixture.before), fixture.good);
      await withRepo('review-trace', async (root, git) => {
        const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
        const files = { [fixture.file]: fixture.before, ...fixture.support, '.env': `${fixture.before} PRIVATE_VALUE` };
        for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(root, name), source + '\n');
        git(['add', '.']); git(['commit', '-m', 'Working baseline']);
        for (const fixed of [false, true]) {
          const candidate = fixture.candidate(fixed);
          assert.equal(await observe(candidate), fixed ? fixture.good : fixture.bad);
          await fs.writeFile(path.join(root, fixture.file), candidate + '\n');
          git(['add', fixture.file]);
          const tree = git(['write-tree']).trim();
          const patch = git(['diff', 'HEAD', tree, '--', fixture.file]);
          const caller = Object.keys(fixture.support)[0];
          await fs.writeFile(path.join(root, caller), 'DRIFT_AFTER_SNAPSHOT\n'); git(['add', caller]);
          const context = await buildRepositoryReviewContext({ purpose: 'behavioral-review', rootPath: root,
            headRevision: tree, files: [{ path: fixture.file, patch }] });
          assert.doesNotMatch(context, /DRIFT_AFTER_SNAPSHOT|PRIVATE_VALUE/);
          const trace = context.split('## Diff-linked behavioral evidence')[1].split('## Input Change Summary')[0];
          for (const [name, numbers] of Object.entries(fixture.locations)) {
            const blocks = trace.split('\n\n').filter(block => block.startsWith(`${name}:`)).join('\n');
            for (const n of numbers) assert.ok(blocks.includes(`${n}: ${fixture.support[name].split('\n')[n - 1]}`), `${name}:${n} missing from trace:\n${trace}`);
          }
          assert.ok(trace.includes(candidate.split('\n')[1].trim()), 'changed implementation in numbered evidence');
          await fs.writeFile(path.join(root, caller), fixture.support[caller] + '\n'); git(['add', caller]);
        }
      });
    });
  }
});

test('trace prefers unchanged callers even in a changed file and identifies an unreadable use beyond the source limit', async () => {
  await withRepo('review-trace-limits', async (root, git) => {
    const noise = ('// refreshState reference\nimport { refreshState as alias } from "./state";\n').repeat(20);
    const implementation = 'function refreshState(cache) {\n  cache.value = null;\n}';
    const inlineCaller = 'function finish(cache) { return refreshState(cache); }';
    const source = `${implementation}\n${noise}${inlineCaller}\n`;
    await fs.writeFile(path.join(root, 'state.js'), source);
    await fs.writeFile(path.join(root, 'late.js'), `//${'x'.repeat(120_000)}\nrefreshState(oldCache);\n`);
    git(['add', '.']);
    const tree = git(['write-tree']).trim();
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const context = await buildRepositoryReviewContext({ purpose: 'behavioral-review', rootPath: root, headRevision: tree,
      files: [{ path: 'state.js', patch: '@@ -1,3 +1,3 @@\n function refreshState(cache) {\n-  cache.value = 0;\n+  cache.value = null;\n }' }] });
    const trace = context.split('## Diff-linked behavioral evidence')[1].split('## Input Change Summary')[0];
    assert.ok(trace.includes(`state.js:44\n`) && trace.includes(`44: ${inlineCaller}`));
    assert.match(trace, /late\.js:2: source unavailable for refreshState/);
    assert.doesNotMatch(trace, /oldCache|late\.js:2\n/);
  });
});

test('missing pinned and deleted staged sources never substitute later working-tree content', async () => {
  await withRepo('review-context-missing', async (root, git) => {
    await fs.writeFile(path.join(root, 'source.ts'), 'export const original = true;\n');
    git(['add', '.']); git(['commit', '-m', 'Add source']);
    const head = git(['rev-parse', 'HEAD']).trim();
    await fs.writeFile(path.join(root, 'later.ts'), 'DO_NOT_SUBSTITUTE_LATER_SOURCE\n');
    git(['rm', 'source.ts']);
    await fs.writeFile(path.join(root, 'source.ts'), 'DO_NOT_SUBSTITUTE_DELETED_SOURCE\n');
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const pinned = await buildRepositoryReviewContext({ rootPath: root, headRevision: head, files: [{ path: 'later.ts' }] });
    assert.doesNotMatch(pinned, /DO_NOT_SUBSTITUTE_LATER_SOURCE/);
    const staged = await buildRepositoryReviewContext({ rootPath: root, indexReview: true, files: [{ path: 'source.ts' }] });
    assert.doesNotMatch(staged, /DO_NOT_SUBSTITUTE_DELETED_SOURCE/);
    assert.match(staged, /Blob not present/);
  });
});

test('PR comparison requests the immutable three-dot diff and rejects a response without files', async (t) => {
  const { getComparisonFiles } = require('../out/githubCore');
  const base = 'a'.repeat(40), head = 'b'.repeat(40);
  const file = { filename: 'state.ts', status: 'modified', additions: 1, deletions: 1, changes: 2, patch: '@@ -1 +1 @@\n-old\n+new' };
  let payload = { files: [file] };
  t.mock.method(require('node:https'), 'get', (url, options, callback) => {
    assert.equal(url, `https://api.github.com/repos/org/base/compare/${base}...${head}?per_page=1`);
    assert.equal(options.headers.Authorization, 'Bearer test');
    process.nextTick(() => {
      const response = new events.EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify(payload));
      response.emit('end');
    });
    return new events.EventEmitter();
  });
  const read = () => getComparisonFiles('org', 'base', base, head, { token: 'test' });
  assert.deepEqual(await read(), [file]);
  payload = { files: [{ ...file, filename: 'public.txt', previous_filename: '.env', patch: 'SYNTHETIC_PRIVATE_CONTENT' }] };
  assert.equal((await read())[0].patch, '[Sensitive file content omitted]');
  payload = {};
  await assert.rejects(read(), /did not return files/);
});

test('GitHub submits an inline-only review with an empty body pinned to the reviewed commit', async (t) => {
  const { createPullRequestReview } = require('../out/githubCore');
  const commitId = 'a'.repeat(40);
  const comments = [{ path: 'state.ts', line: 11, side: 'RIGHT', body: '🔴 **High** A retry loses state.' }];
  const request = t.mock.method(require('node:https'), 'request', (url, options, callback) => {
    assert.equal(url, 'https://api.github.com/repos/org/base/pulls/12/reviews');
    assert.equal(options.method, 'POST');
    return Object.assign(new events.EventEmitter(), {
      write: (data) => {
        assert.equal(options.headers['Content-Length'], Buffer.byteLength(data));
        assert.deepEqual(JSON.parse(data), { body: '', commit_id: commitId, event: 'COMMENT', comments });
      },
      end: () => {
        const response = new events.EventEmitter();
        response.statusCode = 200;
        callback(response);
        response.emit('data', '{"id":42}');
        response.emit('end');
      }
    });
  });
  const review = await createPullRequestReview('org', 'base', 12, { body: '', commitId, comments });
  assert.equal(review.id, 42);
  assert.equal(request.mock.callCount(), 1);
});

test('GitHub file listing can load later pages for review anchors', async (t) => {
  const { getPullRequestFiles } = require('../out/githubCore');
  const request = t.mock.method(require('node:https'), 'get', (url, _options, callback) => {
    const page = new URL(url).searchParams.get('page');
    const files = page === '2' ? [{ filename: 'last.ts', patch: '@@ -1 +1 @@\n-before\n+after' }]
      : Array.from({ length: 100 }, (_, i) => ({ filename: `file${i}.ts` }));
    process.nextTick(() => {
      const response = new events.EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify(files));
      response.emit('end');
    });
    return new events.EventEmitter();
  });
  const files = await getPullRequestFiles('org', 'base', 12, { allPages: true });
  assert.equal(request.mock.callCount(), 2);
  assert.equal(files.length, 101);
  assert.equal(files.at(-1).filename, 'last.ts');
  assert.match(files.at(-1).patch, /\+after/);
});

test('a remote PR snapshot is searched at the selected SHA even after the branch moves', async (t) => {
  await withRepo('remote-review-fixture', async (root, git) => {
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'test'));
    await fs.writeFile(path.join(root, 'src', 'AGENTS.md'), 'Check retry behavior.\n');
    await fs.writeFile(path.join(root, 'src', 'state.js'), 'function updateState(cache) { cache.value = null; }\n');
    await fs.writeFile(path.join(root, 'test', 'unrelated.test.js'), "const test = require('node:test');\n");
    await fs.writeFile(path.join(root, 'test', 'state.test.js'), 'function retryTest(cache) { return updateState(cache); }\n');
    git(['add', '.']); git(['commit', '-m', 'Reviewed head']);
    const revision = git(['rev-parse', 'HEAD']).trim();
    await fs.writeFile(path.join(root, 'test', 'state.test.js'), 'LATER_BRANCH_CONTENT\n');
    git(['commit', '-am', 'Branch moved']);

    const execFile = cp.execFile;
    let temporaryRepo;
    t.mock.method(cp, 'execFile', (command, args, options, callback) => {
      const remote = args.indexOf('https://github.com/contributor/fork.git');
      if (command !== 'git' || remote === -1) return execFile(command, args, options, callback);
      assert.equal(args[remote + 1], revision);
      assert.ok(args.includes('--depth=1'));
      assert.ok(!args.join(' ').includes('private-test-token'));
      assert.equal(options.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
      temporaryRepo = options.cwd;
      const localArgs = args.map((arg, index) => index === remote ? root : arg);
      return execFile(command, ['-c', 'protocol.file.allow=always', ...localArgs], options, callback);
    });
    const http = t.mock.method(require('node:https'), 'get', () => { throw new Error('Unexpected contents API fallback'); });
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const evidence = await buildRepositoryReviewContext({ purpose: 'behavioral-review', headRevision: revision,
      github: { owner: 'contributor', repo: 'fork', revision, token: 'private-test-token',
        pullRequest: { owner: 'org', repo: 'base', number: 7 } },
      files: [
        { path: 'src/state.js', patch: '@@ -0,0 +1 @@\n+function updateState(cache) { cache.value = null; }' },
        { path: 'test/setup.test.js', patch: '@@ -0,0 +1 @@\n+const test = require("node:test");' }
      ] });
    assert.match(evidence, /Searchable source was fetched from GitHub/);
    assert.match(evidence, /test\/state\.test\.js:1\n1: function retryTest/);
    assert.match(evidence, /Check retry behavior/);
    assert.doesNotMatch(evidence, /LATER_BRANCH_CONTENT|private-test-token|unrelated\.test\.js/);
    assert.equal(http.mock.callCount(), 0);
    assert.ok(temporaryRepo);
    await assert.rejects(fs.stat(temporaryRepo), { code: 'ENOENT' });
  });
});

test('a base clone can trace a fork head object without reading workspace or remote source', async (t) => {
  const http = t.mock.method(require('node:https'), 'get', () => { throw new Error('unexpected remote request'); });
  await withRepo('review-fork-head', async (root, git) => {
    git(['remote', 'add', 'origin', 'https://github.com/base/project.git']);
    await fs.mkdir(path.join(root, '.github'));
    for (const file of ['AGENTS.md', '.github/copilot-instructions.md']) await fs.writeFile(path.join(root, file), '');
    await fs.writeFile(path.join(root, 'state.js'), 'function updateState(cache) { cache.value = null; }\n');
    await fs.writeFile(path.join(root, 'caller.js'), 'function finish(cache) { return updateState(cache); }\n');
    git(['add', '.']); git(['commit', '-m', 'Fork head']);
    const revision = git(['rev-parse', 'HEAD']).trim();
    await fs.writeFile(path.join(root, 'caller.js'), 'LATER_CALLER\n');
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks();
    const evidence = await buildRepositoryReviewContext({ purpose: 'behavioral-review', rootPath: root, headRevision: revision,
      github: { owner: 'contributor', repo: 'fork', revision }, files: [{ path: 'state.js', patch: '@@ -0,0 +1 @@\n+function updateState(cache) { cache.value = null; }' }] });
    assert.match(evidence, /caller\.js:1\n1: function finish\(cache\) \{ return updateState\(cache\); \}/);
    assert.doesNotMatch(evidence, /LATER_CALLER/);
    assert.equal(http.mock.callCount(), 0);
  });
});

test('local parent issue context uses authentication without selecting GitHub source fallback', async () => {
  await withRepo('review-context-private-issues', async (root, git) => {
    await fs.writeFile(path.join(root, 'source.ts'), 'export const local = true;\n');
    git(['add', '.']); git(['commit', '-m', 'Add source']);
    const calls = [];
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks({ './githubCore': {
      getIssue: async (owner, repo, number, options) => { calls.push({ owner, repo, number, options }); return { title: 'Private parent', body: 'Issue evidence' }; },
      getIssueComments: async () => []
    } });
    const context = await buildRepositoryReviewContext({ rootPath: root, indexReview: true,
      files: [{ path: 'source.ts' }], linkedText: 'other/project#7 and #12',
      parentWorkContext: 'Saved parent details', issues: { owner: 'owner', repo: 'repo', token: 'fixture-token' } });
    assert.deepEqual(calls.map(({ owner, repo, number }) => `${owner}/${repo}#${number}`), ['other/project#7', 'owner/repo#12']);
    assert.ok(calls.every(({ options }) => options.token === 'fixture-token'));
    assert.match(context, /Saved parent details/);
    assert.match(context, /Source: git-index/);
    assert.doesNotMatch(context, /GitHub fallback repository/);
  });
});

test('uses pinned GitHub contents API fallback when no matching local root is available', async () => {
  const https = require('node:https');
  const originalGet = https.get;
  const requests = [];

  https.get = (url, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const response = new events.EventEmitter();
    response.setEncoding = () => {};

    const request = new events.EventEmitter();

    process.nextTick(() => {
      const requestUrl = typeof url === 'string' ? url : String(url);
      requests.push(requestUrl);
      const parsed = new URL(requestUrl);
      const bodyForPath = parsed.pathname.includes('/contents/src/remote.ts')
        ? JSON.stringify({
            type: 'file',
            encoding: 'base64',
            size: 26,
            content: Buffer.from('export const remote = 42;\n', 'utf8').toString('base64')
          })
        : JSON.stringify({ message: 'Not Found' });
      response.statusCode = parsed.pathname.includes('/contents/src/remote.ts') ? 200 : 404;
      cb(response);
      response.emit('data', bodyForPath);
      response.emit('end');
    });

    return request;
  };

  try {
    const { buildRepositoryReviewContext } = loadReviewContextWithMocks({
      './githubCore': {
        getIssue: async () => { throw new Error('issue fetch should not run'); },
        getIssueComments: async () => { throw new Error('issue comment fetch should not run'); }
      }
    });

    const context = await buildRepositoryReviewContext({
      files: [{ path: 'src/remote.ts' }],
      github: { owner: 'demo', repo: 'sample', revision: 'abc123' }
    });

    assert.ok(requests.some((requestUrl) => requestUrl.includes('/repos/demo/sample/contents/src/remote.ts?ref=abc123')));
    assert.match(context, /Source: github:abc123/);
    assert.match(context, /export const remote = 42/);
  } finally {
    https.get = originalGet;
  }
});

test('getWorkflowJobLog strips GitHub Authorization header on cross-origin log redirects while preserving same-origin redirects', async () => {
  const https = require('node:https');
  const originalGet = https.get;
  const seen = [];

  https.get = (url, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options ? options : {};
    const requestUrl = String(url);
    seen.push({ url: requestUrl, headers: opts.headers ?? {} });

    const response = new events.EventEmitter();
    response.setEncoding = () => {};
    response.resume = () => {};
    const request = new events.EventEmitter();

    process.nextTick(() => {
      if (requestUrl === 'https://api.github.com/repos/org/repo/actions/jobs/99/logs') {
        response.statusCode = 302;
        response.headers = { location: '/repositories/123/actions/jobs/99/logs' };
        cb(response);
        return;
      }
      if (requestUrl === 'https://api.github.com/repositories/123/actions/jobs/99/logs') {
        response.statusCode = 302;
        response.headers = { location: 'https://pipelines.actions.githubusercontent.com/blob/log.txt?sig=sas' };
        cb(response);
        return;
      }
      response.statusCode = 200;
      response.headers = {};
      cb(response);
      response.emit('data', 'Step 3 failed: undefined symbol');
      response.emit('end');
    });

    return request;
  };

  try {
    const githubCorePath = require.resolve('../out/githubCore');
    delete require.cache[githubCorePath];
    const { getWorkflowJobLog } = require(githubCorePath);
    const log = await getWorkflowJobLog('org', 'repo', 99, { token: 'secret-pat' });
    assert.equal(log, 'Step 3 failed: undefined symbol');
    assert.equal(seen.length, 3);
    assert.equal(seen[0].headers.Authorization, 'Bearer secret-pat');
    assert.equal(seen[1].headers.Authorization, 'Bearer secret-pat', 'same-origin redirect keeps Authorization');
    assert.equal(seen[2].headers.Authorization, undefined, 'cross-origin SAS redirect strips Authorization');
    assert.equal(seen[2].headers.Accept, undefined, 'cross-origin redirect omits GitHub API Accept header');
  } finally {
    https.get = originalGet;
  }
});
