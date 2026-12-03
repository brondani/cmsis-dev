const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const { parse, stringify } = require('yaml');

const baseWorkflow = {
  id: 'existing-action', title: 'Existing Action', description: 'Existing description', type: 'prompt',
  inputs: [{ id: 'question', label: 'Question', type: 'text', required: true }], promptTemplate: 'Answer {{question}}.\n'
};

async function withCreator(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-dev-create-workflow-'));
  const state = { root, config: path.join(root, '.cmsis-dev', 'workflows'), warnings: [], steps: [], types: ['github-workflow-run-context'], followUps: ['openReasoning', 'openWorkflowRun'] };
  const uri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });
  class TreeItem { constructor(label) { this.label = label; } }
  class EventEmitter { fire() {} }
  class ThemeIcon { constructor(id) { this.id = id; } }
  class WorkspaceEdit { replace(target, range, text) { Object.assign(this, { target, range, text }); } }
  class Range { constructor(start, end) { Object.assign(this, { start, end }); } }
  const vscode = {
    TreeItem, EventEmitter, ThemeIcon, ThemeColor: ThemeIcon, TreeItemCollapsibleState: { None: 0, Expanded: 2 },
    Uri: { file: uri }, RelativePattern: class {}, Range, WorkspaceEdit,
    workspace: {
      workspaceFolders: [{ uri: uri(root), name: 'fixture' }],
      getConfiguration: () => ({ get: () => state.config }),
      findFiles: async () => [],
      async openTextDocument(target) {
        let contents = await fs.readFile(target.fsPath, 'utf8');
        const editor = {
          isDirty: Boolean(state.dirty), getText: () => contents, positionAt: (offset) => offset,
          apply(edit) { contents = contents.slice(0, edit.range.start) + edit.text + contents.slice(edit.range.end); },
          async save() { await fs.writeFile(target.fsPath, contents); return true; }
        };
        state.editor = editor;
        return editor;
      },
      async applyEdit(edit) { state.editor.apply(edit); return true; }
    },
    window: {
      async showInputBox(options) {
        const step = options.title.split(' · ')[1];
        state.steps.push(step);
        if (state.cancelAt === step) return undefined;
        const responses = { Name: 'Summarize CI', 'Action ID': state.id ?? options.value, Description: 'Explain a failed run.', 'Text input': 'Focus area', 'Task and output': 'List failing jobs and next steps.' };
        if (step === 'Action ID') {
          assert.equal(options.value, 'summarize-ci');
          for (const id of ['../up', 'review-pr', 'commit-changes', 'plan-next-steps', 'con']) assert.ok(options.validateInput(id));
          state.idValidation = options.validateInput(responses[step]);
          if (state.idValidation) return undefined;
        }
        assert.equal(options.validateInput(responses[step]), undefined);
        return responses[step];
      },
      async showQuickPick(options, picker) {
        const step = picker.title.split(' · ')[1];
        state.steps.push(step);
        if (state.cancelAt === step) return undefined;
        if (step === 'Inputs') return options.filter(({ type }) => state.types.includes(type));
        state.offeredFollowUps = options.map(({ id }) => id);
        return options.filter(({ id }) => state.followUps.includes(id));
      },
      async showInformationMessage(_message, options, action) {
        state.confirmation = options?.detail;
        await state.onConfirm?.();
        return state.cancelAt === 'Save' ? undefined : action;
      },
      showWarningMessage(message) { state.warnings.push(message); }
    }
  };

  const loaded = ['workflowConfig', 'createWorkflow', 'actionsProvider', 'actionsService'].map((name) => require.resolve(`../out/${name}`));
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (loaded.includes(parent?.filename)) {
      if (request === 'vscode') return vscode;
      if (request === './workflows/audioTranscription') return {};
      if (request === './workflows/promptWorkflow') return {
        runPromptWorkflow: async (definition, options) => {
          state.invocation = { definition, options };
          return { output: 'Generated', outputFile: uri(path.join(root, 'run.md')), metadata: { followUps: definition.followUps } };
        }
      };
    }
    return original.call(this, request, parent, isMain);
  };
  try {
    const [config, creator, provider, service] = loaded.map((name) => require(name));
    await run({ ...config, ...creator, ...provider, ...service }, state, vscode);
  } finally {
    Module._load = original;
    for (const name of loaded) delete require.cache[name];
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('the creator saves a validated workflow that is discoverable and dispatches like any other Action', async () => {
  await withCreator(async ({ createActionWorkflow, ActionsProvider, listActions, runAction }, state) => {
    state.types.push('text');
    state.onConfirm = () => assert.rejects(fs.access(state.config), { code: 'ENOENT' });
    const created = await createActionWorkflow();
    assert.equal(created.uri.fsPath, path.join(state.config, 'summarize-ci.yml'));
    const yaml = await fs.readFile(created.uri.fsPath, 'utf8');
    assert.match(yaml, /^# yaml-language-server: \$schema=\.\/workflow.schema.json/);
    await fs.access(path.join(state.config, 'workflow.schema.json'));
    const workflow = parse(yaml);
    assert.ok(require('../out/workflowSchema').workflowDocumentSchema.safeParse(workflow).success);
    assert.deepEqual(workflow.inputs.map(({ id, label, required }) => [id, label, required]), [
      ['instructions', 'Focus area', true], ['workflowRun', 'GitHub Actions run', true]
    ]);
    assert.deepEqual(state.offeredFollowUps, ['openReasoning', 'fixInChat', 'openWorkflowRun']);
    assert.deepEqual(workflow.followUps, ['openReasoning', 'openWorkflowRun']);
    assert.match(state.confirmation, /List failing jobs and next steps/);
    assert.match(workflow.promptTemplate, /\{\{instructions\}\}/);
    const values = require('../out/workflowContextCore').buildWorkflowRunContextValues('workflowRun', 'org', 'repo', 42, {
      htmlUrl: 'https://github.com/org/repo/actions/runs/42', displayTitle: 'Fixture CI', headSha: 'sha', runNumber: 42
    }, [], 'compiler error');
    const prompt = require('../out/workflowCore').buildWorkflowPrompt(workflow.promptTemplate, { ...values, instructions: 'Test first' });
    assert.match(prompt, /Fixture CI[\s\S]*compiler error/);
    assert.doesNotMatch(prompt, /\{\{/);

    const provider = new ActionsProvider();
    const groups = await provider.getChildren();
    const custom = groups.find(({ label }) => label === 'Custom Actions');
    const [item] = await provider.getChildren(custom);
    assert.equal(item.workflow.id, workflow.id);
    assert.equal(item.command.command, 'cmsisDev.runActionInChat');
    assert.ok((await listActions()).some(({ id }) => id === workflow.id));
    const inputs = { instructions: 'Test first', workflowRun: 'org/repo#42' };
    assert.equal((await runAction(workflow.id, state.root, { inputs })).status, 'completed');
    assert.deepEqual(state.invocation.options.inputs, inputs);
  });
});

test('cancellation makes no files, and an existing ID or filename is protected', async () => {
  await withCreator(async ({ createActionWorkflow }, state) => {
    state.cancelAt = 'Save';
    assert.equal(await createActionWorkflow(), undefined);
    await assert.rejects(fs.access(state.config), { code: 'ENOENT' });

    await fs.mkdir(state.config, { recursive: true });
    const existing = path.join(state.config, 'unrelated-name.yaml');
    await fs.writeFile(existing, stringify({ ...baseWorkflow, id: 'Summarize-CI' }));
    state.cancelAt = undefined;
    assert.equal(await createActionWorkflow(), undefined);
    assert.match(state.idValidation, /already in use/);
    const conflict = path.join(state.config, 'summarize-ci.yml');
    await fs.writeFile(existing, stringify(baseWorkflow));
    state.onConfirm = () => fs.writeFile(conflict, stringify({ ...baseWorkflow, id: 'other-action' }));
    await assert.rejects(createActionWorkflow(), /Workflow file .* already exists/);
    assert.equal(parse(await fs.readFile(conflict, 'utf8')).id, 'other-action');
  });
});

test('a workflow reuses the workspace schema and the creator detects a location change before saving', async () => {
  await withCreator(async ({ createActionWorkflow }, state) => {
    const expected = state.config;
    state.onConfirm = () => { state.config = path.join(state.root, 'other'); };
    await assert.rejects(createActionWorkflow(), /workflow location changed/);
    await assert.rejects(fs.access(expected), { code: 'ENOENT' });
    await assert.rejects(fs.access(state.config), { code: 'ENOENT' });
    state.config = expected;
    state.onConfirm = undefined;
    await fs.mkdir(path.dirname(expected), { recursive: true });
    await fs.writeFile(path.join(path.dirname(expected), 'workflow.schema.json'), '{}');
    const created = await createActionWorkflow();
    assert.match(await fs.readFile(created.uri.fsPath, 'utf8'), /^# yaml-language-server: \$schema=\.\.\/workflow.schema.json/);
    await assert.rejects(fs.access(path.join(expected, 'workflow.schema.json')), { code: 'ENOENT' });
  });
});

test('configured YAML files keep their existing Actions and comments, including single-workflow documents', async () => {
  await withCreator(async ({ createActionWorkflow, listActions }, state) => {
    for (const [index, original] of [baseWorkflow, { workflow: baseWorkflow }, { workflows: [baseWorkflow] }].entries()) {
      state.config = path.join(state.root, `actions-${index}.yaml`);
      const yaml = `# yaml-language-server: $schema=./workflow.schema.json\n# Workspace action documentation\n${stringify(original).replace('promptTemplate:', '# Template note\n' + ' '.repeat(index === 2 ? 4 : index === 1 ? 2 : 0) + 'promptTemplate:')}`;
      await fs.writeFile(state.config, yaml);
      assert.equal((await createActionWorkflow()).uri.fsPath, state.config);
      const updated = await fs.readFile(state.config, 'utf8');
      assert.match(updated, /^# yaml-language-server: \$schema=\.\/workflow.schema.json/);
      assert.match(updated, /# Workspace action documentation/);
      assert.match(updated, /# Template note/);
      assert.deepEqual(parse(updated).workflows[0], baseWorkflow);
      assert.ok((await listActions()).some(({ id }) => id === 'summarize-ci'));
    }
    state.config = path.join(state.root, 'empty-list.yaml');
    await fs.writeFile(state.config, '# Empty action list\nworkflows: []\n');
    await createActionWorkflow();
    assert.deepEqual(parse(await fs.readFile(state.config, 'utf8')).workflows.map(({ id }) => id), ['summarize-ci']);
  });
});

test('a dirty or invalid configured file is left intact', async () => {
  await withCreator(async ({ createActionWorkflow }, state) => {
    state.config = path.join(state.root, 'actions.yaml');
    const source = stringify(baseWorkflow);
    await fs.writeFile(state.config, source);
    state.dirty = true;
    await assert.rejects(createActionWorkflow(), /Save your existing edits/);
    assert.equal(await fs.readFile(state.config, 'utf8'), source);
    state.dirty = false;
    await fs.writeFile(state.config, 'workflows: [');
    await assert.rejects(createActionWorkflow(), /Fix the workflow YAML/);
    assert.equal(await fs.readFile(state.config, 'utf8'), 'workflows: [');
  });
});
