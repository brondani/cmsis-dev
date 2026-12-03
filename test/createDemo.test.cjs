const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { createDemoActionDefinition } = require('../out/actionDefinitions');
const { getRelatedRunFilePaths } = require('../out/runRetentionCore');

test('recently closed PRs are ordered by closure, even when older PRs were updated later', async (t) => {
  const { listRecentlyClosedPullRequests } = require('../out/githubCore');
  const pages = [];
  t.mock.method(https, 'get', (url, _options, callback) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get('state'), 'closed');
    assert.equal(parsed.searchParams.get('sort'), 'updated');
    const page = Number(parsed.searchParams.get('page'));
    pages.push(page);
    const batch = page === 1
      ? Array.from({ length: 30 }, (_, index) => ({ number: index + 1, closed_at: '2026-11-01T00:00:00Z', updated_at: '2026-12-12T00:00:00Z' }))
      : [{ number: 31, closed_at: '2026-12-10T00:00:00Z' }, { number: 32, closed_at: '2026-12-11T00:00:00Z' }];
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify(batch));
      response.emit('end');
    });
    return new EventEmitter();
  });
  const result = await listRecentlyClosedPullRequests('example', 'demo');
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(result.map((pull) => pull.number), [32, 31, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('hardware recordings snapshot matching board and mounted-device packs only', (t) => {
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), path.join(__dirname, 'demo-pack-fixture.py')], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.equal(result.status, 0, result.stderr);
});

test('source validation accepts a commented line and catches an off-by-one Quick Open jump', (t) => {
  const script = [
    'import runpy, sys, types',
    'sys.modules["release_renderer"] = types.ModuleType("release_renderer")',
    'verify = runpy.run_path(sys.argv[1])["verify_source"]',
    'source = {"file": "src/example.cpp", "line": 359, "contains": "runTest();"}',
    'state = {"activeFile": "src/example.cpp", "cursorLine": 359, "visibleRanges": [{"start": 351, "end": 366}],',
    '         "lines": {"359": "  runTest(); // Verify the visible result."}}',
    'verify.__globals__["editor_state"] = lambda _: state',
    'verify(None, "workbench.action.quickOpen", source, "scene 2", timeout=0)',
    'state["cursorLine"] = 360',
    'try:',
    '    verify(None, "workbench.action.quickOpen", source, "scene 2", timeout=0)',
    'except RuntimeError as error:',
    '    assert "scene 2: source assertion failed for src/example.cpp:359" == str(error)',
    'else:',
    '    raise AssertionError("a visible line is insufficient when Quick Open jumps to the wrong line")'
  ].join('\n');
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), '-c', script,
    path.join(__dirname, '../resources/demo_workbench_renderer.py')], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('v0.0.1 dispatches workbench shortcuts and localized VSIX labels, not extension host command IDs', (t) => {
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const script = [
    'import runpy, sys, types',
    'from unittest.mock import Mock',
    'renderer = Mock()',
    'sys.modules["release_renderer"] = renderer',
    'adapter = runpy.run_path(sys.argv[1])',
    'record = runpy.run_path(sys.argv[2])',
    'launch = record["launch_scene"]',
    'keys = record["workbench_keys"]()',
    'assert set(keys) == {item["command"] for item in adapter["workbench_commands"]()}',
    'pointer = types.SimpleNamespace(env={})',
    'launch(None, pointer, "workbench.action.quickOpen", keys, workbench=True)',
    'renderer.key.assert_called_once_with({}, "ctrl+p")',
    'launch(None, pointer, "sample.view.focus", {"sample.view.focus": "Focus on Files View"}, workbench=False)',
    'renderer.quick_pick.assert_called_once_with(None, pointer, "ctrl+shift+p", "Focus on Files View", "Focus on Files View", view=True)',
    'for invalid in [{"settings": {"x.y": True}, "scenes": []}, {"scenes": [{"actions": []}]}]:',
    '    try: adapter["validate_workbench_storyboard"]({"DemoError": ValueError}, invalid)',
    '    except ValueError as error: assert "require a VSIX" in str(error)',
    '    else: raise AssertionError("VSIX-only input must not be accepted in workbench mode")'
  ].join('\n');
  const result = spawnSync(python[0], [...python.slice(1), '-c', script,
    path.resolve(__dirname, '../resources/demo_creator.py'),
    path.resolve(__dirname, '../resources/demo_workbench_renderer.py')], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('artifact discovery keeps the newest Linux VSIX builds for the selected commit', async (t) => {
  const { listLinuxVsixArtifactsForCommit } = require('../out/githubCore');
  const head = 'a'.repeat(40);
  const day = (value) => '2026-12-' + value + 'T09:00:00Z';
  const digest = 'sha256:' + 'b'.repeat(64);
  const artifact = (id, name, created_at, extra = {}) => ({ id, name, created_at, expired: false, ...extra });
  const data = {
    ['?head_sha=' + head + '&per_page=20']: { workflow_runs: [
      { id: 1, name: 'CI', head_sha: head },
      { id: 2, name: 'CI retry', head_sha: head },
      { id: 3, name: 'CI', head_sha: head },
      { id: 4, name: 'macOS packaging', head_sha: head },
      { id: 5, name: 'CI without artifact access', head_sha: head },
      { id: 6, name: 'Cross packaging', head_sha: head },
      { id: 7, name: 'Different commit', head_sha: 'f'.repeat(40) }
    ] },
    '/1/artifacts?per_page=100': { artifacts: [
      artifact(10, 'LINUX-VSIX', day('08')),
      artifact(11, 'Linux VSIX alias', day('08')),
      artifact(12, 'VSIX Windows', day('12')),
      artifact(13, 'vsix-macos', day('12')),
      artifact(14, 'Linux VSIX aarch64', day('12')),
      artifact(15, 'linux-debug-symbols', day('12')),
      artifact(16, 'Linux VSIX checksums', day('12')),
      artifact(17, 'VSIX', day('12')),
      artifact(18, 'expired-linux-vsix', day('12'), { expired: true }),
      artifact(19, 'linux-vsix-x86', day('12')),
      artifact(23, 'vsix-linux-arm', day('12'))
    ] },
    '/1/jobs?filter=all&per_page=100': { total_count: 2, jobs: [
      { name: 'Build', labels: ['ubuntu-latest'] },
      { name: 'Build', labels: ['macos-latest'] }
    ] },
    '/2/artifacts?per_page=100': { artifacts: [
      artifact(20, 'Linux VSIX alias', day('09'), { digest }),
      artifact(21, 'linux-vsix', day('10'), { digest }),
      artifact(22, 'arm-cmsis-ubuntu24.04-x86_64.vsix', day('10'))
    ] },
    '/3/artifacts?per_page=100': { artifacts: [artifact(30, 'package.vsix', day('11'))] },
    '/3/jobs?filter=all&per_page=100': { total_count: 2, jobs: [
      { name: 'Package', labels: ['ubuntu-24.04'] },
      { name: 'Deploy', labels: ['windows-latest'], conclusion: 'skipped' }
    ] },
    '/4/artifacts?per_page=100': { artifacts: [artifact(40, 'package.vsix', day('12'))] },
    '/6/artifacts?per_page=100': { artifacts: [artifact(60, 'package.vsix', day('12'))] },
    '/6/jobs?filter=all&per_page=100': { total_count: 1, jobs: [
      { name: 'Package for macOS', labels: ['ubuntu-latest'] }
    ] }
  };
  t.mock.method(https, 'get', (url, _options, callback) => {
    const key = url.split('/actions/runs')[1];
    assert.ok(Object.hasOwn(data, key) || key === '/5/artifacts?per_page=100', key);
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = Object.hasOwn(data, key) ? 200 : 403;
      callback(response);
      response.emit('data', JSON.stringify(data[key] ?? {}));
      response.emit('end');
    });
    return new EventEmitter();
  });
  assert.deepEqual(await listLinuxVsixArtifactsForCommit('example', 'demo', head, {}), [
    { name: 'package.vsix', workflow: 'CI', url: 'https://github.com/example/demo/actions/runs/3/artifacts/30' },
    { name: 'arm-cmsis-ubuntu24.04-x86_64.vsix', workflow: 'CI retry', url: 'https://github.com/example/demo/actions/runs/2/artifacts/22' },
    { name: 'linux-vsix', workflow: 'CI retry', url: 'https://github.com/example/demo/actions/runs/2/artifacts/21' }
  ]);
});

test('PR issue discovery reads GitHub closing issue references across repositories', async (t) => {
  const { listPullRequestClosingIssues } = require('../out/githubCore');
  const manual = 'https://github.com/example/demo/issues/42';
  const crossRepo = 'https://github.com/example/other/issues/8';
  const reply = (data, callback) => {
    const response = new EventEmitter();
    response.statusCode = 200;
    callback(response);
    response.emit('data', JSON.stringify(data));
    response.emit('end');
  };
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url, 'https://api.github.com/graphql');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    const request = new EventEmitter();
    request.write = (body) => {
      const { query, variables } = JSON.parse(body);
      assert.match(query, /pullRequest\(number: \$number\).*closingIssuesReferences\(first: 50\)/);
      assert.deepEqual(variables, { owner: 'example', repo: 'demo', number: 8 });
    };
    request.end = () => {
      queueMicrotask(() => reply({ data: { repository: { pullRequest: { closingIssuesReferences: {
        nodes: [{ url: manual }, { url: crossRepo }]
      } } } } }, callback));
    };
    return request;
  });
  assert.deepEqual(await listPullRequestClosingIssues('example', 'demo', 8, { token: 'fixture-token' }), [manual, crossRepo]);
  assert.deepEqual(await listPullRequestClosingIssues('example', 'demo', 8, {}), []);
});

test('brief references support arbitrary text extensions and protect implicit local and web reads', async (t) => {
  const { demoBriefReferences, resolveDemoReferenceFile, readDemoWebReference } = require('../out/workflows/demoBriefCore');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis brief references '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.github'));
  await fs.writeFile(path.join(root, '.github', 'fixture.plan'), 'Workflow notes');
  await fs.writeFile(path.join(root, '.env'), 'private');
  assert.deepEqual(demoBriefReferences([
    'Use [notes](<release notes.plan>) and .github/fixture.plan.',
    'Review <https://github.com/example/project/issues/42> with #9 and example/project#13.',
    'Read [example][docs].', '[docs]: https://example.com/guide'
  ].join('\n')), {
    links: ['https://example.com/guide', 'https://github.com/example/project/issues/42'],
    files: ['release notes.plan', '.github/fixture.plan'],
    issues: ['#9', 'example/project#13']
  });
  assert.equal(await resolveDemoReferenceFile('.github/fixture.plan', root, root),
    path.join(root, '.github', 'fixture.plan'));
  assert.equal(await resolveDemoReferenceFile('.env', root, root), undefined);
  assert.equal(await resolveDemoReferenceFile('file://remote.example/share/notes.txt', root, root), undefined);
  for (const url of ['https://127.0.0.1/notes', 'https://[::1]/notes', 'https://user:pass@example.com/notes']) {
    await assert.rejects(readDemoWebReference(url), /public HTTPS reference/);
  }
});

test('Demo Creator fits oversized Git diffs within the UTF-8 byte budget', (t) => {
  const small = "diff --git a/story.py b/story.py\n@@ -1 +1 @@\n-print('Hello')\n+print('Hello, engineer')\n";
  const large = 'diff --git a/generated.txt b/generated.txt\n@@ -0,0 +1,700 @@\n' + ('+' + 'é'.repeat(200) + '\n').repeat(700);
  const script = [
    'import json, runpy, sys',
    'excerpt_diff = runpy.run_path(sys.argv[1])["excerpt_diff"]',
    'diffs = json.loads(sys.stdin.buffer.read())',
    'print(json.dumps([excerpt_diff(diff) for diff in diffs]))'
  ].join('\n');
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), '-c', script, path.resolve(__dirname, '../resources/demo_creator.py')], {
    input: JSON.stringify([small, large + small]),
    encoding: 'utf8'
  });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [smallResult, [excerpt, truncated]] = JSON.parse(result.stdout);
  assert.deepEqual(smallResult, [small, false]);
  assert.equal(truncated, true);
  assert.ok(Buffer.byteLength(excerpt) <= 100_000);
  assert.ok(excerpt.endsWith(small));
  assert.ok(excerpt.startsWith(large.split('\n', 3).join('\n')));
  assert.doesNotMatch(excerpt, /\uFFFD/);
});

test('the Demo Creator adapter plans and validates VSIX storyboards', (t) => {
  const script = [
    'import io, json, runpy, sys, tempfile',
    'from pathlib import Path',
    'main = runpy.run_path(sys.argv[1])["main"]',
    'head, base = "a" * 40, "b" * 40',
    'def git(*args):',
    '    if args[0] == "cat-file": return f"parent {base}\\n\\nExample change"',
    '    if args[0] == "--literal-pathspecs":',
    '        assert args[1:] == ("ls-tree", "--full-tree", head, "--", "fixture.txt")',
    '        return "100644 blob fixture"',
    '    assert "--diff-filter=ACDMR" in args',
    '    return "Delete the old command"',
    'release = {"DemoError": ValueError, "oid": lambda ref: head, "git": git,',
    '           "changed_paths": lambda base, head: [], "validate_recording": lambda draft: draft}',
    'main.__globals__["load_release"] = lambda _: release',
    'sys.argv = ["adapter", "archive", "plan", "--commit", "HEAD"]',
    'assert main() == 0',
    'with tempfile.TemporaryDirectory() as temp:',
    '    output = Path(temp) / "storyboard.json"',
    '    scenes = [{"command": "fixture.open", "narration": "Open the view.", "expected": "Fixture", "file": "fixture.txt",',
    '               "input": {"text": "Fixture", "submit": True}}]',
    '    payload = {"revision": {"head": head}, "title": "Open a fixture", "scenes": scenes, "pronunciations": {"CMSIS": "see am sees"}}',
    '    payload["settings"] = {"fixture.enabled": True}',
    '    sys.stdin = type("Input", (), {"buffer": io.BytesIO(json.dumps(payload).encode())})()',
    '    sys.argv = ["adapter", "archive", "finish-plan", "--out", str(output)]',
    '    assert main() == 0',
    '    print(output.read_text())'
  ].join('\n');
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), '-c', script, path.resolve(__dirname, '../resources/demo_creator.py')], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [plan, ...draftLines] = result.stdout.trim().split(/\r?\n/);
  const { prompt, schema } = JSON.parse(plan);
  assert.match(prompt, /VSIX installed[\s\S]*Delete the old command/);
  assert.match(prompt, /observable change after each scene/);
  assert.match(prompt, /real inputs and examples from the brief or pinned revision/);
  const { title, scenes } = schema.oneOf[0].properties;
  assert.equal(title.maxLength, 104);
  assert.deepEqual(scenes.items.required, ['command', 'narration', 'expected']);
  assert.deepEqual(scenes.items.properties.input.required, ['text']);
  const draft = JSON.parse(draftLines.join('\n'));
  assert.equal(draft.version, 1);
  assert.equal(draft.title, 'Open a fixture');
  assert.deepEqual(draft.settings, { 'fixture.enabled': true });
  assert.equal(draft.scenes[0].file, 'fixture.txt');
  assert.deepEqual(draft.scenes[0].input, { text: 'Fixture', submit: true });
  assert.deepEqual(draft.pronunciations, { CMSIS: 'see am sees' });
});

test('VSIX planning reads complete labels from the pinned tree, not the working copy', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-pinned-labels-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet');
  const view = path.join(root, 'view.tsx');
  await fs.writeFile(view, '<Field label="Target Board (Optional)" />');
  git('add', 'view.tsx');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  const head = git('rev-parse', 'HEAD');
  await fs.writeFile(view, '<Field label="Target Board" />');
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), '-c',
    'import runpy, sys; print(runpy.run_path(sys.argv[1])["pinned_ui_evidence"](sys.argv[2], []))',
    path.join(__dirname, '../resources/demo_creator.py'), head], { cwd: root, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /view\.tsx:1:.*label="Target Board \(Optional\)"/);
  assert.doesNotMatch(result.stdout, /label="Target Board"/);
});

test('the Demo Creator adapter exposes view commands from a VSIX with no command contributions', (t) => {
  const script = [
    'import argparse, json, runpy, sys, tempfile, zipfile',
    'from pathlib import Path',
    'adapter = runpy.run_path(sys.argv[1])',
    'manifest = {"publisher": "example", "name": "demo", "version": "1.0.0", "contributes": {',
    '    "viewsContainers": {"activitybar": [{"id": "example", "title": "Example"}]},',
    '    "views": {"example": [{"id": "example.items", "name": "Items"}]}}}',
    'with tempfile.TemporaryDirectory() as temp:',
    '    package = Path(temp) / "example.vsix"',
    '    with zipfile.ZipFile(package, "w") as archive:',
    '        archive.writestr("[Content_Types].xml", "")',
    '        archive.writestr("extension.vsixmanifest", "")',
    '        archive.writestr("extension/package.json", json.dumps(manifest))',
    '    release = {"stage_input": lambda source, output: "example-digest", "DemoError": ValueError}',
    '    args = argparse.Namespace(out=package, source=package, pr_artifact=None)',
    '    print(json.dumps(adapter["stage_vsix"](release, args)["commands"]))'
  ].join('\n');
  const python = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
  const result = spawnSync(python[0], [...python.slice(1), '-c', script, path.resolve(__dirname, '../resources/demo_creator.py')], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python launcher unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { command: 'workbench.view.extension.example', title: 'Example' },
    { command: 'example.items.focus', title: 'Items' }
  ]);
});

test('Create Demo collects a brief and linked PR evidence and renders only the reviewed VSIX storyboard', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis demo '));
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis demo brief '));
  for (const dir of [root, other]) t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runs = path.join(root, 'runs');
  const storage = path.join(root, 'storage');
  const archive = path.join(storage, 'demo-creator', 'demo-creator-0.0.1.tar.gz');
  const adapter = path.resolve(__dirname, '../resources/demo_creator.py');
  const release = Buffer.from('verified release fixture');
  const vsix = Buffer.from('demo package fixture');
  const digest = crypto.createHash('sha256').update(vsix).digest('hex');
  await fs.mkdir(runs);
  const externalBrief = path.join(other, 'demo plan.custom');
  await fs.writeFile(externalBrief, [
    'Show users how to finish a migration.', '[Reference](<release notes.txt>)', 'Use #9 and other/project#12.',
    'https://example.com/guide;v=2?sections=a,b https://example.com/unavailable',
    'https://github.com/example/demo/pull/17'
  ].join('\n'));
  await fs.writeFile(path.join(other, 'release notes.txt'), 'Background from the release notes.');
  const secondBrief = path.join(root, 'storyboard direction');
  await fs.writeFile(secondBrief, 'End on the visible result. [Details](<release notes.txt>)');
  await fs.writeFile(path.join(root, 'release notes.txt'), 'The workspace has its own release notes.');
  const artifactUrl = 'https://github.com/example/demo/actions/runs/123/artifacts/456';
  const prUrl = 'https://github.com/example/demo/pull/17';
  const revision = { kind: 'commit', base: 'a'.repeat(40), head: 'b'.repeat(40), files: ['demo.txt'] };
  const prRevision = { ...revision, kind: 'pr', head: 'c'.repeat(40) };
  const pull = { number: 17, title: 'Make migration easier', body: 'Explain the new default. Fixes #8.',
    htmlUrl: prUrl, author: 'developer', headRef: 'feature', baseRef: 'main', baseSha: prRevision.base, headSha: prRevision.head };
  const secondPull = { ...pull, number: 18, htmlUrl: 'https://github.com/example/demo/pull/18', headSha: 'd'.repeat(40) };
  const title = 'Find a CMSIS item';
  const scenes = [{ command: 'example.items.focus', narration: 'Open the CMSIS view.', expected: 'Demo view', pauseAfter: 0.4,
    input: { text: 'example filter' } }];
  const pronunciations = { CMSIS: 'see am sees' };
  const recordingStoryboard = { version: 1, title, scenes, pronunciations };
  const workbenchScenes = [{ ...scenes[0], command: 'workbench.action.quickOpen' }];
  const model = { id: 'selected-demo-model', vendor: 'cmsis-dev-openai-proxy' };
  const fileUri = (fsPath) => ({ scheme: 'file', fsPath, toString: () => fsPath });
  const calls = [], issueCalls = [], pullCalls = [], artifactCalls = [], prompts = [], errors = [], opened = [], played = [];
  const mirrors = new Map();
  const gitFetches = [];
  const state = { confirm: false, choices: ['brief', 'pulls', 'vsix'], inputSteps: [] };
  const vsCode = {
    commands: { executeCommand: async (command, uri, editor) => {
      assert.deepEqual([command, editor], ['vscode.openWith', 'vscode.videoPreview']);
      if (state.previewError) throw new Error(state.previewError);
      played.push(uri.fsPath);
      state.onPreview?.();
    } },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: () => ({ CMSIS_PACK_ROOT: path.join(root, 'installed packs') }) }),
      workspaceFolders: [{ uri: fileUri(root), name: 'demo workspace' }],
      openTextDocument: async (uri) => uri,
      get textDocuments() { return state.dirty ? [{ uri: fileUri(state.dirty), isDirty: true }] : []; }
    },
    window: {
      createQuickPick: () => {
        let accept, change, hide;
        return {
          onDidAccept(fn) { accept = fn; }, onDidChangeValue(fn) { change = fn; }, onDidHide(fn) { hide = fn; },
          async show() {
            if (state.pasteIntoPicker) {
              this.value = state.pasteIntoPicker;
              change(this.value);
              assert.equal(this.activeItems[0].url, this.value);
            } else {
              this.activeItems = [await vsCode.window.showQuickPick(this.items, this)];
            }
            accept();
          },
          hide() { hide(); }, dispose() {}
        };
      },
      showQuickPick: async (choices, options) => {
        state.inputSteps.push(options.title);
        if (options.title === 'Create Demo: pull request selection') {
          assert.equal(options.canPickMany, true);
          assert.match(choices[0].label, /Enter PR references manually/);
          assert.equal(choices[1].description, 'Open · feature → main');
          assert.equal(choices[1].detail, '@developer');
          const closed = choices.find((item) => item.description?.startsWith('Closed ·'));
          if (!state.linkedOnlyArtifact) assert.equal(closed.pull.number, 18);
          return state.manualPull ? [choices[0]] : [state.chooseClosed ? closed : choices[1]];
        }
        if (options.title === 'Create Demo: select a VSIX') {
          const artifacts = choices.filter((item) => item.url);
          assert.equal(artifacts[0].label, 'linux-vsix');
          assert.equal(choices[1].label, '$(window) Use VS Code without a VSIX');
          if (state.linkedOnlyArtifact) {
            assert.deepEqual(artifacts.map(({ label }) => label), ['linux-vsix', 'head-linux-vsix', 'other-linux-vsix']);
          }
          const picked = choices.find((item) => item.description?.includes('example/demo#17'));
          assert.ok(picked, 'Offers a CI build from the candidate PR');
          return picked;
        }
        if (options.title === 'Create Demo: recording revision') {
          state.revisionChoices = choices.map(({ label }) => label);
          return choices.find(({ label }) => label === state.revisionChoice);
        }
        assert.equal(options.title, 'Create Demo: storyboard inputs');
        assert.equal(options.canPickMany, true);
        state.offered = choices.map(({ id, label, picked }) => [id, label, Boolean(picked)]);
        return state.choices?.flatMap((id) => choices.filter((item) => item.id === id));
      },
      showInputBox: async ({ title }) => {
        state.inputSteps.push(title);
        if (title.endsWith('manual pull requests')) return '#17';
        assert.match(title, /VSIX source/);
        return state.cancelVsix ? undefined : state.blankVsix ? '' : '"demo package.vsix"';
      },
      showOpenDialog: async (options) => {
        state.inputSteps.push(options.title);
        assert.equal(options.canSelectMany, true);
        assert.equal(options.filters, undefined);
        return state.cancelBrief ? undefined : [fileUri(externalBrief), fileUri(secondBrief)];
      },
      showTextDocument: async (uri) => opened.push(uri.fsPath),
      showWarningMessage: async () => state.confirm ? 'Render Video' : undefined,
      showErrorMessage: async (message, options, action) => {
        if (message.endsWith('failed')) assert.equal(options.modal, true);
        errors.push(options?.detail ?? message);
        state.repairAction = action;
      },
      showInformationMessage: async (_message, action) => state.openAfterSave ? action : undefined,
      withProgress: async (_options, task) => task()
    },
    ProgressLocation: { Notification: 15 },
    CancellationError: class extends Error {},
    Uri: { file: fileUri }
  };
  const mocks = {
    vscode: vsCode,
    '../workflowConfig': { resolveWorkflowRunsDirUri: async () => fileUri(runs) },
    '../github': {
      resolveGitReposFromWorkspace: async () => state.noCheckout ? [] : [{ rootPath: root, owner: 'example', repo: 'demo' }],
      listOpenPullRequests: async () => state.linkedOnlyArtifact ? [pull, secondPull] : [pull],
      listRecentlyClosedPullRequests: async () => [secondPull],
      getIssue: async (owner, repo, number, { token, signal }) => {
        assert.equal(token, 'configured-token');
        assert.ok(signal instanceof AbortSignal);
        issueCalls.push([owner, repo, number]);
        return { htmlUrl: `https://github.com/${owner}/${repo}/issues/${number}`,
          title: `Issue ${number}`, body: `Acceptance criteria for issue ${number}`, state: 'closed', commentsCount: number === 8 ? 1 : 0 };
      },
      getIssueComments: async () => [{ body: 'The result should appear in the sidebar.' }],
      listPullRequestClosingIssues: async (_owner, _repo, number) => number === 17
        ? ['https://github.com/example/demo/issues/8'] : [],
      getPullRequest: async (...args) => {
        pullCalls.push(args.slice(0, 3));
        if (state.unavailablePull) throw new Error('Forbidden');
        return args[2] === 18 ? secondPull : pull;
      },
      getPullRequestFiles: async () => [{ filename: 'src/ui.ts', status: 'modified', patch: '+Show the migration panel' }],
      listLinuxVsixArtifactsForCommit: async (owner, repo, head, { token, signal }) => {
        artifactCalls.push([owner, repo, head, token]);
        assert.ok(signal instanceof AbortSignal);
        if (state.linkedOnlyArtifact && head !== prRevision.head) return [{
          name: head === revision.head ? 'head-linux-vsix' : 'other-linux-vsix',
          workflow: 'CI', url: artifactUrl.replace(/456$/, head === revision.head ? '457' : '458')
        }];
        return (state.relatedArtifact || state.linkedOnlyArtifact) && head === prRevision.head ? [
          { name: 'linux-vsix', workflow: 'CI', url: artifactUrl }
        ] : [];
      }
    },
    '../localGitCore': {
      tryRunGitCommand: async (directory, [command, verify, endOfOptions, ref]) => {
        if (command === 'merge-base') return revision.base;
        if (verify === '--is-shallow-repository') return 'false';
        assert.deepEqual([command, verify, endOfOptions], ['rev-parse', '--verify', '--end-of-options']);
        assert.match(ref, /\^\{commit\}$/);
        const name = ref.slice(0, -9);
        if (directory !== root) return mirrors.get(directory)?.has(name) ? name : undefined;
        if (state.missingCommit === name) return undefined;
        return name === 'HEAD' ? revision.head : name;
      },
      runGitCommand: async (directory, args, { env, signal }) => {
        assert.ok(signal instanceof AbortSignal);
        if (args[0] === 'init') {
          assert.notEqual(directory, root);
          assert.deepEqual(args, ['init', '--bare', '--template=']);
          mirrors.set(directory, new Set());
          return '';
        }
        const endpoint = args.indexOf('https://github.com/example/demo.git');
        assert.ok(endpoint > 0);
        assert.equal(env.GIT_CONFIG_COUNT, '1');
        assert.ok(!args.some((arg) => arg.includes('configured-token')));
        if (args.includes('ls-remote')) {
          assert.equal(directory, root);
          assert.deepEqual(args.slice(endpoint + 1), ['HEAD']);
          return `${revision.head}\tHEAD\n`;
        }
        assert.ok(args.includes('fetch'));
        const refs = args.slice(endpoint + 1);
        gitFetches.push({ directory, refs });
        if (state.fetchUnavailable) throw new Error('GitHub refused the revision');
        for (const sha of refs) mirrors.get(directory).add(sha);
        return '';
      }
    },
    '../secrets': { getGitHubToken: async () => state.useGhLogin ? undefined : 'configured-token' },
    '../runRetention': { beginRunWrite() {}, finishRunWrite() {}, pruneSavedRuns: async () => {} },
    './demoBriefCore': {
      ...require('../out/workflows/demoBriefCore'),
      readDemoWebReference: async (url) => {
        if (url.includes('unavailable')) throw new Error('Offline');
        return 'Migration guide explains the confirmation step.';
      }
    },
    './promptWorkflow': { generateWithLanguageModel: async (prompt, options) => {
      assert.equal(options.model, model);
      assert.match(prompt, /product videomaker[\s\S]*user task[\s\S]*viewer can recognize or reproduce/);
      assert.match(prompt, /selected diff[\s\S]*(?:VSIX command metadata|Supported workbench commands)[\s\S]*"scenes"/);
      prompts.push(prompt);
      if (state.unavailable) return { modelName: 'test', content: JSON.stringify({ unavailableReason: state.unavailable }) };
      const selectedScenes = state.invalidCommand ? [{ ...scenes[0], command: 'not.in.vsix' }]
        : state.plannedWorkbench ? workbenchScenes : scenes;
      return { modelName: 'test', content: state.invalidJson ? 'Not JSON' : JSON.stringify({ title, scenes: selectedScenes, pronunciations }) };
    } },
    'node:crypto': { ...crypto, createHash: () => ({ update: (data) => ({
      digest: () => data.equals(release) ? 'd56478360baadb764c934c6c6cf0ebe7d23d4a5ebbc09ede7b09810ce8508f98'
        : crypto.createHash('sha256').update(data).digest('hex')
    }) }) },
    'node:child_process': {
      execFile(executable, args, options, done) {
        assert.ok(options.cwd === root || mirrors.has(options.cwd));
        assert.equal(options.shell, undefined);
        if (executable === 'gh') {
          assert.deepEqual(args, ['api', '--hostname', 'github.com', 'repos/example/demo/actions/artifacts/456',
            '--jq', '.workflow_run.head_sha // empty']);
          assert.equal(options.env?.GH_TOKEN, state.useGhLogin ? undefined : 'configured-token');
          return state.unavailableArtifact ? done({ code: 1 }, '', 'Forbidden') : done(null, prRevision.head, '');
        }
        const offset = args.indexOf(archive);
        assert.ok(offset > 0);
        assert.equal(args[offset - 1], adapter);
        const [operation, ...parameters] = args.slice(offset + 1);
        const output = parameters.at(-1);
        calls.push([operation, ...parameters]);
        if (operation === 'plan') {
          state.plannedWorkbench = parameters.includes('--workbench');
          const chosen = parameters.includes(`--head=${secondPull.headSha}`) ? { ...prRevision, head: secondPull.headSha }
            : parameters.includes(`--head=${prRevision.head}`) ? prRevision
            : parameters.includes(`--commit=${prRevision.head}`) ? { ...revision, head: prRevision.head } : revision;
          return done(null, JSON.stringify({ revision: chosen, prompt: 'selected diff', schema: { required: ['scenes'] }, diffTruncated: state.diffTruncated,
            commands: state.plannedWorkbench ? [{ command: 'workbench.action.quickOpen' }] : undefined }), '');
        }
        if (operation === 'stage-vsix') {
          assert.equal(options.env?.GH_TOKEN, parameters.includes('--pr-artifact') && !state.useGhLogin ? 'configured-token' : undefined);
          fs.writeFile(output, vsix).then(() => done(null, JSON.stringify({
            extension: 'example.demo@1.0', sha256: digest, commands: [{ command: 'example.items.focus' }]
          }), ''), done);
          return;
        }
        if (operation === 'finish-plan') {
          const stdin = new PassThrough();
          stdin.on('data', (chunk) => {
            assert.deepEqual(parameters, [...(state.plannedWorkbench ? ['--workbench'] : []), '--out', output]);
            assert.deepEqual(JSON.parse(chunk.toString()), {
              revision: state.expectedRevision ?? revision, title, scenes: state.plannedWorkbench ? workbenchScenes : scenes, pronunciations
            });
            fs.writeFile(output, JSON.stringify(state.plannedWorkbench ? { ...recordingStoryboard, scenes: workbenchScenes }
              : recordingStoryboard)).then(() => done(null, '', ''), done);
          });
          return { stdin };
        }
        assert.equal(operation, 'record');
        if (state.webviewFailure) {
          assert.ok(parameters.includes('--source'));
          assert.ok(parameters.includes('--diagnostics'));
          const prefix = parameters[parameters.indexOf('--diagnostics') + 1];
          const report = { phase: 'verify', command: 'example.items.focus', target: 'Target Board',
            frames: [{ frame: 'Workbench / Create Solution', nearbyLabels: ['Target Board (Optional)'] }] };
          Promise.all([fs.writeFile(prefix + '.json', JSON.stringify(report)), fs.writeFile(prefix + '.png', 'fixture image')])
            .then(() => done({ code: 1 }, '', "RuntimeError: scene 1: expected visible text 'Target Board'"), done);
          return;
        }
        if (state.reportSourceFailure) {
          const prefix = parameters[parameters.indexOf('--diagnostics') + 1];
          Promise.all([
            fs.writeFile(prefix + '.json', '{"editor":{"activeFile":"src/example.cpp","cursorLine":326}}'),
            fs.writeFile(prefix + '.png', 'fixture image')
          ]).then(() => done({ code: 1 }, '', 'RuntimeError: scene 1: source assertion failed for src/example.cpp:326'), done);
          return;
        }
        if (state.noVideo) return done(null, '', '');
        if (state.stdoutError) return done({ code: 1 }, state.stdoutError, '');
        if (state.renderError) return done({ code: 1 }, '', state.renderError);
        fs.copyFile(parameters[parameters.indexOf('--script') + 1], output).then(() => done(null, '', ''), done);
      }
    }
  };
  const modulePath = require.resolve('../out/workflows/createDemo');
  const repositoryModule = require.resolve('../out/workflows/demoRepository');
  const originalLoad = Module._load;
  let demo;
  try {
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === repositoryModule && request === '../localGitCore') return mocks[request];
      if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
      return originalLoad.call(this, request, parent, isMain);
    };
    demo = require(modulePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }
  const runDemo = (options = {}) => demo.runCreateDemo(createDemoActionDefinition, storage, { model, ...options });
  const programmatic = { inputs: { vsix: '"demo package.vsix"' } };
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://github.com/brondani/demo-creator/releases/download/v0.0.1/demo-creator-0.0.1.tar.gz');
    return new Response(++downloads === 1 ? 'invalid release' : release);
  });
  await assert.rejects(runDemo({ inputs: { base: 'main' } }), /both comparison refs/);
  await assert.rejects(runDemo(programmatic), /SHA-256 check/);
  await assert.rejects(fs.stat(archive), { code: 'ENOENT' });
  assert.deepEqual(state.inputSteps, []);

  const allInputs = state.choices;
  state.choices = undefined;
  await assert.rejects(runDemo({ interactive: true }), vsCode.CancellationError);
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs']);
  state.choices = allInputs;
  state.manualPull = true;
  state.cancelVsix = true;
  await assert.rejects(runDemo({ interactive: true }), vsCode.CancellationError);
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs', 'Create Demo: pull request selection',
    'Create Demo: manual pull requests', 'Create Demo: VSIX source']);
  delete state.manualPull;
  state.cancelVsix = false;
  state.cancelBrief = true;
  await assert.rejects(runDemo({ interactive: true }), vsCode.CancellationError);
  state.cancelBrief = false;
  assert.equal(calls.length, 0);
  assert.deepEqual(state.inputSteps.splice(0), [
    'Create Demo: storyboard inputs', 'Create Demo: pull request selection', 'Create Demo: VSIX source', 'Select demo brief files'
  ]);
  assert.deepEqual(state.offered, [
    ['pulls', '$(git-pull-request) GitHub pull requests', true],
    ['vsix', '$(extensions) Local or remote generated VSIX', true],
    ['brief', '$(file-text) Demo brief', false]
  ]);

  issueCalls.length = 0;
  pullCalls.length = 0;
  artifactCalls.length = 0;
  state.relatedArtifact = true;
  state.expectedRevision = prRevision;
  state.diffTruncated = true;
  const run = await runDemo({ interactive: true });
  assert.deepEqual(state.inputSteps.splice(0), [
    'Create Demo: storyboard inputs', 'Create Demo: pull request selection', 'Create Demo: select a VSIX', 'Select demo brief files'
  ]);
  assert.equal(run.status, 'completed');
  assert.equal(run.model, 'test');
  assert.deepEqual(run.followUps, ['openDemoStoryboard', 'renderDemoVideo']);
  assert.deepEqual(issueCalls, [['example', 'demo', 9], ['other', 'project', 12], ['example', 'demo', 8]]);
  assert.deepEqual(pullCalls, []);
  assert.deepEqual(artifactCalls, [
    ['example', 'demo', prRevision.head, 'configured-token'], ['example', 'demo', revision.head, 'configured-token']
  ]);
  assert.deepEqual(calls.map((call) => call[0]), ['plan', 'stage-vsix', 'finish-plan']);
  assert.deepEqual(calls[1].slice(0, -2), ['stage-vsix', '--pr-artifact', 'example/demo', '456', '--commit', prRevision.head]);
  const prompt = prompts.at(-1);
  for (const evidence of [
    'Acceptance criteria for issue 12', 'The result should appear in the sidebar.', 'Make migration easier', 'Show the migration panel',
    'Show users how to finish a migration', 'Background from the release notes', 'Migration guide explains the confirmation step',
    'End on the visible result.', 'The workspace has its own release notes.'
  ]) assert.ok(prompt.includes(evidence), evidence);
  const [receipt, , meta, storyboard, video, savedVsix] = getRelatedRunFilePaths(run.outputUri);
  assert.equal(run.storyboardUri, storyboard);
  assert.deepEqual(JSON.parse(await fs.readFile(meta, 'utf8')).demoRecording, { commit: prRevision.head, sha256: digest, extension: 'example.demo@1.0' });
  assert.deepEqual(await fs.readFile(savedVsix), vsix);
  const receiptText = await fs.readFile(receipt, 'utf8');
  assert.match(receiptText, /No video has been rendered yet/);
  assert.ok(receiptText.includes(`example/demo#17 at \`${prRevision.head}\``));
  assert.match(receiptText, /drafted from excerpts[\s\S]*unavailable could not be read/);
  assert.equal(downloads, 2);

  await demo.openDemoVideoForRun(fileUri(receipt));
  assert.match(errors.at(-1), /Render a demo video for this run first/);
  await demo.openDemoStoryboardForRun(fileUri(receipt));
  assert.deepEqual(opened, [storyboard]);
  const beforeRender = calls.length;
  assert.deepEqual(await demo.renderDemoForRun(fileUri(receipt), storage), { status: 'cancelled', outputUri: receipt });
  assert.equal(await fs.readFile(receipt, 'utf8'), receiptText);
  assert.equal(calls.length, beforeRender);
  state.confirm = true;
  state.dirty = storyboard;
  assert.equal((await demo.renderDemoForRun(fileUri(receipt), storage)).status, 'failed');
  assert.match(errors.at(-1), /Save the storyboard/);
  assert.match(await fs.readFile(receipt, 'utf8'), /latest render failed[\s\S]*Save the storyboard/);
  assert.equal(calls.length, beforeRender);
  state.dirty = false;
  const reviewed = { ...recordingStoryboard, scenes: [{ ...scenes[0], narration: 'Reviewed narration' }] };
  await fs.writeFile(storyboard, JSON.stringify(reviewed));
  state.openAfterSave = true;
  const openedFromNotification = new Promise((resolve) => { state.onPreview = resolve; });
  assert.deepEqual(await demo.renderDemoForRun(fileUri(receipt), storage), {
    status: 'completed', outputUri: receipt, videoUri: video
  });
  state.openAfterSave = false;
  assert.deepEqual(calls.at(-1).slice(0, 10), ['record', '--source', savedVsix, '--sha256', digest, '--commit', prRevision.head,
    '--editor-cache', path.dirname(archive), '--script']);
  assert.equal(path.basename(calls.at(-1)[10]), 'candidate.json');
  assert.ok(!calls.at(-1).includes('--pack-root'));
  assert.deepEqual(JSON.parse(await fs.readFile(video, 'utf8')), reviewed);
  const updatedReceipt = await fs.readFile(receipt, 'utf8');
  assert.match(updatedReceipt, /Video rendered successfully/);
  assert.ok(updatedReceipt.includes(`[Open the video](./${path.basename(video)})`));
  assert.doesNotMatch(updatedReceipt, /latest render failed|No video has been rendered/);
  assert.match(updatedReceipt, /Recording revision: example\/demo#17/);
  await openedFromNotification;
  delete state.onPreview;
  assert.deepEqual(played, [video]);
  state.previewError = 'Access to local video was denied.';
  await demo.openDemoVideoForRun(fileUri(receipt));
  assert.match(errors.at(-1), /Access to local video was denied/);
  delete state.previewError;

  const originalMetadata = await fs.readFile(meta, 'utf8');
  const hardwareRun = JSON.parse(originalMetadata);
  hardwareRun.demoRecording.extension = 'Arm.cmsis-csolution@1.2.3';
  await fs.writeFile(meta, JSON.stringify(hardwareRun));
  assert.equal((await demo.renderDemoForRun(fileUri(receipt), storage)).status, 'completed');
  const hardwareArgs = calls.at(-1);
  assert.equal(hardwareArgs[hardwareArgs.indexOf('--pack-root') + 1], path.join(root, 'installed packs'));
  await fs.writeFile(meta, originalMetadata);

  const existingReceipt = '# Create Demo\r\n\r\nNotes from the user.\r\n';
  await fs.writeFile(receipt, existingReceipt);

  state.webviewFailure = true;
  const failedPreflight = await demo.renderDemoForRun(fileUri(receipt), storage);
  assert.match(failedPreflight.message, /Preflight \(example\.items\.focus\).*Create Solution: "Target Board \(Optional\)"/);
  assert.equal(failedPreflight.previousVideoUri, video);
  assert.equal(failedPreflight.diagnosticsUri, receipt + '.demo.failure.json');
  assert.equal(failedPreflight.screenshotUri, receipt + '.demo.failure.png');
  assert.match(await fs.readFile(receipt, 'utf8'), /Target Board \(Optional\)[\s\S]*Editor diagnostics[\s\S]*Screenshot/);
  delete state.webviewFailure;

  for (const [failure, expected, sceneFailure] of [
    ['renderer failed', /renderer failed/],
    ['error during connect: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.', /Linux engine is unavailable.*retry rendering this demo run/],
    ['RuntimeError: scene 1 command example.open: no response from the VS Code extension host', /timed out waiting for scene 1 command example\.open .*clicks that complete it/],
    ["RuntimeError: scene 1: expected visible text 'Result ready'\nRenderer exited.",
      /scene 1.*Result ready.*viewport.*label that first appears/, { scene: 1, reason: 'not-observed-in-viewport' }],
    ["RuntimeError: scene 2: expected text was already visible before the command",
      /scene 2.*already present before the command.*label that first appears/, { scene: 2, reason: 'already-present' }],
    ["RuntimeError: scene 2: could not click 'Select Board': no visible exact match",
      /scene 2.*could not click 'Select Board'/, { scene: 2, reason: 'click' }]
  ]) {
    state.renderError = failure;
    const failed = await demo.renderDemoForRun(fileUri(receipt), storage);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.previousVideoUri, video);
    assert.equal(failed.videoUri, undefined);
    assert.deepEqual(failed.sceneFailure, sceneFailure);
    assert.equal(state.repairAction, sceneFailure ? 'Open Storyboard' : undefined);
    assert.match(failed.message, expected);
    assert.match(errors.at(-1), expected);
    const failedReceipt = await fs.readFile(receipt, 'utf8');
    assert.match(failedReceipt, /latest render failed[\s\S]*The previous video is available[\s\S]*Notes from the user/);
    assert.equal(failedReceipt.split('## Demo video').length, 2);
    assert.deepEqual(JSON.parse(await fs.readFile(video, 'utf8')), reviewed);
  }
  state.renderError = '';
  state.stdoutError = 'Container startup was blocked.';
  assert.match((await demo.renderDemoForRun(fileUri(receipt), storage)).message, /Container startup was blocked/);
  delete state.stdoutError;
  state.noVideo = true;
  assert.match((await demo.renderDemoForRun(fileUri(receipt), storage)).message, /did not produce a video/);
  delete state.noVideo;
  const beforeDirtyReceipt = await fs.readFile(receipt, 'utf8');
  state.dirty = receipt;
  const renderedWithDirtyReceipt = await demo.renderDemoForRun(fileUri(receipt), storage);
  assert.equal(renderedWithDirtyReceipt.status, 'completed');
  assert.match(renderedWithDirtyReceipt.receiptWarning, /run page has unsaved edits/);
  assert.equal(await fs.readFile(receipt, 'utf8'), beforeDirtyReceipt);
  state.dirty = false;
  state.relatedArtifact = false;
  delete state.expectedRevision;
  state.diffTruncated = false;
  const savedRuns = await fs.readdir(runs);
  for (const [flag, value, expected] of [
    ['invalidJson', true, /invalid storyboard JSON/],
    ['unavailable', 'This requires a signed-in service.', /offline VS Code.*signed-in service/],
    ['invalidCommand', true, /command missing from the selected VSIX/]
  ]) {
    state[flag] = value;
    await assert.rejects(runDemo(programmatic), expected);
    assert.deepEqual(await fs.readdir(runs), savedRuns);
    delete state[flag];
  }
  await assert.rejects(runDemo({ inputs: { ...programmatic.inputs, briefFile: externalBrief } }), /inside the selected repository/);
  const supplied = path.join(root, 'brief.custom');
  await fs.writeFile(supplied, Buffer.concat([Buffer.from([255, 254]), Buffer.from('UTF-16 brief for the user-facing workflow.', 'utf16le')]));
  await runDemo({ inputs: { ...programmatic.inputs, briefFile: 'brief.custom' } });
  assert.match(prompts.at(-1), /UTF-16 brief for the user-facing workflow/);
  const directUrl = 'https://example.com/download?token=example';
  await runDemo({ inputs: { vsix: directUrl } });
  assert.equal(calls.at(-2)[1], `--source=${directUrl}`);
  const drive = 'https://drive.google.com/file/d/test_file-123/view?resourcekey=abc';
  await runDemo({ inputs: { vsix: 'https://www.google.com/url?q=' + encodeURIComponent(drive) } });
  assert.equal(calls.at(-2)[1], '--source=https://drive.usercontent.google.com/download?id=test_file-123&export=download&confirm=t&resourcekey=abc');
  state.expectedRevision = { ...revision, head: prRevision.head };
  await runDemo({ inputs: { vsix: artifactUrl } });
  assert.deepEqual(calls.at(-3), ['plan', `--commit=${prRevision.head}`]);
  assert.deepEqual(calls.at(-2).slice(0, 6), ['stage-vsix', '--pr-artifact', 'example/demo', '456', '--commit', prRevision.head]);
  state.useGhLogin = true;
  await runDemo({ inputs: { vsix: artifactUrl } });
  delete state.useGhLogin;
  delete state.expectedRevision;
  state.choices = ['vsix'];
  await runDemo({ interactive: true });
  assert.equal(calls.at(-2)[0], 'stage-vsix');
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs', 'Create Demo: VSIX source']);

  state.linkedOnlyArtifact = true;
  state.expectedRevision = prRevision;
  state.choices = ['pulls', 'vsix'];
  await runDemo({ interactive: true });
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs', 'Create Demo: pull request selection', 'Create Demo: select a VSIX']);
  assert.deepEqual(calls.at(-2).slice(0, 6), ['stage-vsix', '--pr-artifact', 'example/demo', '456', '--commit', prRevision.head]);
  state.pasteIntoPicker = directUrl;
  await runDemo({ interactive: true });
  assert.equal(calls.at(-2)[1], `--source=${directUrl}`);
  state.pasteIntoPicker = drive.replace("https://", "");
  await runDemo({ interactive: true });
  assert.equal(calls.at(-2)[1], '--source=https://drive.usercontent.google.com/download?id=test_file-123&export=download&confirm=t&resourcekey=abc');
  delete state.pasteIntoPicker;
  state.inputSteps.splice(0);
  delete state.linkedOnlyArtifact;

  const prInputs = { ...programmatic.inputs, urls: prUrl };
  state.expectedRevision = prRevision;
  state.choices = ['pulls'];
  const workbench = await runDemo({ interactive: true });
  assert.equal(workbench.status, 'completed');
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs', 'Create Demo: pull request selection']);
  assert.deepEqual(calls.at(-2), ['plan', `--base=${prRevision.base}`, `--head=${prRevision.head}`, '--workbench']);
  assert.deepEqual(JSON.parse(await fs.readFile(`${workbench.outputUri}.meta.json`, 'utf8')).demoRecording, { commit: prRevision.head });
  assert.match(await fs.readFile(workbench.outputUri, 'utf8'), /Microsoft VS Code without a VSIX/);
  assert.equal((await demo.renderDemoForRun(fileUri(workbench.outputUri), storage)).status, 'completed');
  assert.ok(!calls.at(-1).includes('--source'));
  state.reportSourceFailure = true;
  const failedSource = await demo.renderDemoForRun(fileUri(workbench.outputUri), storage);
  assert.deepEqual(failedSource.sceneFailure, { scene: 1, reason: 'source-location' });
  assert.equal(failedSource.diagnosticsUri, workbench.outputUri + '.demo.failure.json');
  assert.equal(failedSource.screenshotUri, workbench.outputUri + '.demo.failure.png');
  assert.equal(failedSource.editorLocation, 'Last observed editor: src/example.cpp:326.');
  assert.match(await fs.readFile(failedSource.diagnosticsUri, 'utf8'), /"cursorLine":326/);
  assert.match(await fs.readFile(workbench.outputUri, 'utf8'), /\[Editor diagnostics\].*\.demo\.failure\.json.*\[Screenshot\].*\.demo\.failure\.png/);
  delete state.reportSourceFailure;

  state.chooseClosed = true;
  state.expectedRevision = { ...prRevision, head: secondPull.headSha };
  const closed = await runDemo({ interactive: true });
  assert.match(await fs.readFile(closed.outputUri, 'utf8'), /Recording revision: example\/demo#18/);
  assert.deepEqual(state.inputSteps.splice(0), ['Create Demo: storyboard inputs', 'Create Demo: pull request selection']);
  delete state.chooseClosed;
  state.expectedRevision = prRevision;

  state.choices = ['pulls', 'vsix'];
  state.blankVsix = true;
  await runDemo({ interactive: true });
  assert.deepEqual(state.inputSteps.splice(0), [
    'Create Demo: storyboard inputs', 'Create Demo: pull request selection', 'Create Demo: VSIX source'
  ]);
  assert.equal(calls.at(-2).at(-1), '--workbench');
  delete state.blankVsix;

  const prOnly = await runDemo({ inputs: prInputs });
  assert.equal(prOnly.status, 'completed');
  assert.deepEqual(calls.at(-3), ['plan', `--base=${prRevision.base}`, `--head=${prRevision.head}`]);
  assert.ok(prompts.at(-1).includes(`Recording workspace: example/demo#17 at ${prRevision.head}`));
  assert.equal(JSON.parse(await fs.readFile(`${prOnly.outputUri}.meta.json`, 'utf8')).demoRecording.commit, prRevision.head);

  state.missingCommit = prRevision.head;
  const fromGitHub = await runDemo({ inputs: prInputs });
  assert.equal(fromGitHub.status, 'completed');
  assert.deepEqual(gitFetches.at(-1).refs, [prRevision.head, prRevision.base]);
  assert.deepEqual(JSON.parse(await fs.readFile(`${fromGitHub.outputUri}.meta.json`, 'utf8')).demoGitHubRepository,
    { owner: 'example', repo: 'demo', pullNumber: 17 });
  await assert.rejects(fs.stat(gitFetches.at(-1).directory), { code: 'ENOENT' });
  state.fetchUnavailable = true;
  const beforeRevisionFailure = calls.length;
  await assert.rejects(runDemo({ inputs: prInputs }), /Could not fetch the demo revision from example\/demo.*GitHub refused the revision/);
  await assert.rejects(fs.stat(gitFetches.at(-1).directory), { code: 'ENOENT' });
  delete state.fetchUnavailable;
  assert.equal(calls.length, beforeRevisionFailure);
  delete state.missingCommit;
  state.unavailablePull = true;
  await assert.rejects(runDemo({ inputs: prInputs }), /Could not resolve related pull requests.*example\/demo#17/);
  assert.equal(calls.length, beforeRevisionFailure);
  delete state.unavailablePull;

  delete state.expectedRevision;
  await runDemo({ inputs: { ...prInputs, commit: 'HEAD' } });
  assert.deepEqual(calls.at(-3), ['plan', `--commit=${revision.head}`]);
  await assert.rejects(runDemo({ inputs: { vsix: artifactUrl, commit: 'HEAD' } }), /artifact was built at.*selected revision/);
  state.unavailableArtifact = true;
  await assert.rejects(runDemo({ inputs: { vsix: artifactUrl } }), /Could not resolve the Actions artifact's build commit/);
  delete state.unavailableArtifact;

  const multiplePulls = { ...programmatic.inputs, urls: `${prUrl} ${secondPull.htmlUrl}` };
  await assert.rejects(runDemo({ inputs: multiplePulls }), /Several related pull requests.*example\/demo#17.*example\/demo#18/);
  state.expectedRevision = prRevision;
  for (const selector of [{ pullRequest: prUrl }, { base: prRevision.base, head: prRevision.head }]) {
    await runDemo({ inputs: { ...multiplePulls, ...selector } });
    assert.deepEqual(calls.at(-3), ['plan', `--base=${prRevision.base}`, `--head=${prRevision.head}`]);
  }
  state.revisionChoice = 'example/demo#17';
  state.choices = [];
  await runDemo({ interactive: true, inputs: multiplePulls });
  assert.deepEqual(state.offered, [['pulls', '$(git-pull-request) GitHub pull requests', true], ['brief', '$(file-text) Demo brief', false]]);
  assert.deepEqual(state.revisionChoices, ['example/demo#17', 'example/demo#18', 'Use HEAD']);
  await runDemo({ inputs: { vsix: artifactUrl, urls: prUrl } });
  assert.deepEqual(calls.at(-3), ['plan', `--base=${prRevision.base}`, `--head=${prRevision.head}`]);
  state.noCheckout = true;
  state.expectedRevision = { ...revision, head: prRevision.head };
  const remoteOnly = await runDemo({ inputs: { vsix: artifactUrl } });
  const remoteMeta = JSON.parse(await fs.readFile(`${remoteOnly.outputUri}.meta.json`, 'utf8'));
  assert.equal(remoteMeta.demoRepositoryRoot, undefined);
  assert.deepEqual(remoteMeta.demoGitHubRepository, { owner: 'example', repo: 'demo' });
  assert.deepEqual(gitFetches.at(-1).refs, [prRevision.head]);
  const remoteVideo = await demo.renderDemoForRun(fileUri(remoteOnly.outputUri), storage);
  assert.equal(remoteVideo.status, 'completed');
  assert.ok(remoteVideo.videoUri);
  await assert.rejects(fs.stat(gitFetches.at(-1).directory), { code: 'ENOENT' });
  delete state.expectedRevision;
  await runDemo({ inputs: { ...programmatic.inputs, githubRepository: 'https://github.com/example/demo' } });
  assert.deepEqual(calls.at(-3), ['plan', `--commit=${revision.head}`]);
  delete state.noCheckout;

  const savedMetadata = JSON.parse(await fs.readFile(meta, 'utf8'));
  const beforeInvalidRecording = calls.length;
  for (const demoRecording of [undefined, { ...savedMetadata.demoRecording, sha256: 'invalid' }]) {
    await fs.writeFile(meta, JSON.stringify({ ...savedMetadata, demoRecording }));
    await demo.renderDemoForRun(fileUri(receipt), storage);
    assert.match(errors.at(-1), /no valid VSIX recording metadata/);
    assert.equal(calls.length, beforeInvalidRecording);
    assert.deepEqual(JSON.parse(await fs.readFile(video, 'utf8')), reviewed);
  }
});
