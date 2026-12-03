const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');

test('manifest and clean runtime expose native Actions without legacy entry points', async () => {
  const manifest = require('../package.json');
  const lock = require('../package-lock.json');
  const tools = manifest.contributes.languageModelTools;
  assert.deepEqual(tools.map((tool) => tool.name), ['cmsisDevActions']);
  const actions = tools.find((tool) => tool.name === 'cmsisDevActions');
  assert.equal(actions.toolReferenceName, 'cmsisDevActions');
  assert.equal(actions.canBeReferencedInPrompt, true);
  assert.deepEqual(actions.inputSchema.required, ['operation']);
  assert.deepEqual(actions.inputSchema.properties.operation.enum, ['list', 'run', 'read-handoff', 'continue', 'cancel']);
  assert.equal(actions.inputSchema.additionalProperties, false);
  assert.equal(manifest.contributes.chatParticipants, undefined);
  assert.ok(!actions.inputSchema.properties.modelId);
  assert.equal(manifest.bin, undefined);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.ok(!Object.keys(manifest.scripts).some((name) => /mcp|cli/.test(name)));
  assert.equal(manifest.main, './out/extension.js');
  assert.ok(manifest.contributes.languageModelChatProviders.length > 0);

  for (const removed of ['chatParticipant', 'cli', 'mcp/server', 'workflowContextResolverCore', 'workflowRegistryCore']) {
    for (const extension of ['.js', '.js.map']) {
      await assert.rejects(fs.access(path.join(root, 'out', ...removed.split('/')) + extension), { code: 'ENOENT' });
    }
  }
  for (const command of ['runActionInChat', 'createActionWorkflow', 'transcribeAudio', 'reviewChangesInChat', 'reviewCommit', 'startWork', 'autoRebase', 'commitChanges', 'planNextStepsForRunOutput', 'executeRunOutput']) {
    assert.ok(manifest.contributes.commands.some((item) => item.command === `cmsisDev.${command}`));
  }
  assert.equal(manifest.contributes.menus['view/title'].find((item) => item.command === 'cmsisDev.createActionWorkflow').when, 'view == cmsisDev.actions');
  assert.equal(manifest.contributes.commands.find((item) => item.command === 'cmsisDev.commitChangesForActiveOutput').title, 'CMSIS-Dev: Commit Changes');
  for (const alias of ['attachRunOutputToChat', 'fixInChatForActiveOutput', 'executeRunOutputInChat']) {
    const id = `cmsisDev.${alias}`;
    assert.ok(!manifest.contributes.commands.some((item) => item.command === id));
    assert.ok(!Object.values(manifest.contributes.menus).flat().some((item) => item.command === id));
  }
  const followUpCommands = [
    'cmsisDev.openPrForActiveOutput',
    'cmsisDev.openIssueForActiveOutput',
    'cmsisDev.openWorkflowRunForActiveOutput',
    'cmsisDev.openReasoningForActiveOutput',
    'cmsisDev.startWorkForActiveOutput',
    'cmsisDev.postCommentForActiveOutput',
    'cmsisDev.planNextStepsForRunOutput',
    'cmsisDev.executeRunOutput',
    'cmsisDev.submitPrForActiveOutput',
    'cmsisDev.createPrForActiveOutput',
    'cmsisDev.reviewCommitForActiveOutput',
    'cmsisDev.commitChangesForActiveOutput'
  ];
  const editorTitleCommands = manifest.contributes.menus['editor/title'].map((item) => item.command);
  const contextCommands = manifest.contributes.menus['view/item/context'].map((item) => item.command);
  for (const command of followUpCommands) {
    assert.ok(editorTitleCommands.includes(command), `editor/title includes ${command}`);
    assert.ok(contextCommands.includes(command), `view/item/context includes ${command}`);
    const declaration = manifest.contributes.commands.find((item) => item.command === command);
    assert.ok(declaration?.icon && typeof declaration.icon === 'object', `${command} uses light/dark colored SVG icon object`);
    for (const theme of ['light', 'dark']) {
      const iconRel = declaration.icon[theme];
      assert.match(iconRel, /^media\/icons\/.+\.svg$/);
      const svg = await fs.readFile(path.join(root, ...iconRel.split('/')), 'utf8');
      assert.match(svg, /<svg\b[\s\S]*#[0-9A-Fa-f]{6}/, `${iconRel} contains an explicit semantic color`);
      assert.doesNotMatch(svg, /currentColor/, `${iconRel} uses explicit theme color rather than monochrome currentColor`);
    }
  }
  const commandPalette = manifest.contributes.menus.commandPalette;
  const scmTitle = manifest.contributes.menus['scm/title'];
  assert.doesNotMatch(JSON.stringify(manifest.contributes), /inCodex|chatgpt\.sidebar/i);
  assert.equal(scmTitle.find((item) => item.command === 'cmsisDev.reviewChangesInChat')?.when, 'scmProvider == git');
  assert.equal(commandPalette.find((item) => item.command === 'cmsisDev.reviewChangesInChat')?.when, undefined);
  assert.equal(manifest.contributes.views.cmsisDev.find((item) => item.id === 'cmsisDev.actions')?.when, undefined);
  for (const [standalone, activeOutput, key] of [
    ['cmsisDev.startWork', 'cmsisDev.startWorkForActiveOutput', 'canStartWork'],
    ['cmsisDev.reviewCommit', 'cmsisDev.reviewCommitForActiveOutput', 'canReviewCommit'],
    ['cmsisDev.commitChanges', 'cmsisDev.commitChangesForActiveOutput', 'canCommitChanges']
  ]) {
    const guard = `resourceScheme == file && cmsisDev.activeOutput.${key}`;
    assert.equal(commandPalette.find((item) => item.command === activeOutput)?.when, guard);
    assert.equal(commandPalette.find((item) => item.command === standalone)?.when, `!cmsisDev.activeOutput.${key}`);
  }
});

test('native catalog merges bundled workflows with live workspace overrides', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-dev-actions-registry-'));
  const configPath = path.join(workspace, 'workflows');
  await fs.mkdir(configPath);
  const warnings = [];
  const uri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => fsPath });
  const vscode = {
    Uri: { file: uri },
    workspace: {
      workspaceFolders: [{ uri: uri(workspace) }],
      getConfiguration: () => ({ get: () => configPath })
    },
    window: { showWarningMessage: (message) => warnings.push(message) }
  };
  const configModule = require.resolve('../out/workflowConfig');
  const serviceModule = require.resolve('../out/actionsService');
  const originalLoad = Module._load;
  const unexpectedExecution = () => { throw new Error('Catalog discovery executed an Action'); };
  Module._load = function (request, parent, isMain) {
    if ([configModule, serviceModule].includes(parent?.filename) && request === 'vscode') return vscode;
    if (parent?.filename === serviceModule && request === './workflows/promptWorkflow') {
      return { runPromptWorkflow: unexpectedExecution, populateGitScmInput: unexpectedExecution };
    }
    if (parent?.filename === serviceModule && request === './workflows/audioTranscription') {
      return { runAudioTranscription: unexpectedExecution };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[configModule];
  delete require.cache[serviceModule];
  const workflow = (id, title) => ({
    id, title, description: 'Workspace Action', type: 'prompt',
    inputs: [{ id: 'text', label: 'Text', required: true }], promptTemplate: '{{text}}'
  });
  try {
    const { listActions } = require(serviceModule);
    const bundled = await listActions();
    assert.ok(bundled.some((action) => action.id === 'review-changes'));
    assert.ok(bundled.some((action) => action.id === 'review-commit'));
    assert.ok(bundled.some((action) => action.id === 'transcribe-audio'));
    assert.ok(bundled.some((action) => action.id === 'start-work'));
    assert.ok(!bundled.some((action) => action.id === 'plan-next-steps'));
    assert.ok(bundled.some((action) => action.id === 'commit-changes'));
    assert.ok(!bundled.some((action) => action.id === 'commit-message'));
    assert.match(bundled.find((action) => action.id === 'review-changes').description, /staged diff against HEAD/i);
    const target = bundled.find((action) => action.id === 'explain-issue');
    const definitions = await require(configModule).loadWorkflowDefinitions();
    for (const id of ['auto-rebase', 'start-work']) {
      const definition = definitions.find((item) => item.id === id);
      assert.equal(definition.type, id);
      assert.equal(definition.promptTemplate, undefined, 'guarded YAML does not require a prompt');
    }
    const transcription = definitions.find((item) => item.id === 'transcribe-audio');
    assert.equal(transcription.type, 'transcribe-audio');
    assert.deepEqual(transcription.inputs, []);
    assert.match(transcription.promptTemplate, /{{transcript}}/);
    assert.match(transcription.promptTemplate, /{{sectionSummaries}}/);
    const transcriptionOverride = path.join(configPath, 'transcribe-audio.yml');
    const legacyTranscription = { ...transcription, title: 'Workspace recording', description: 'Transcribe workspace media' };
    delete legacyTranscription.promptTemplate;
    for (const promptTemplate of [undefined, ' ']) {
      await fs.writeFile(transcriptionOverride, JSON.stringify({ ...legacyTranscription, promptTemplate }));
      assert.equal((await listActions()).find((item) => item.id === 'transcribe-audio').title, 'Workspace recording');
      assert.equal((await require(configModule).loadWorkflowDefinitions()).find((item) => item.id === 'transcribe-audio').promptTemplate, transcription.promptTemplate);
    }
    const customizedPrompt = 'Workspace report: {{transcript}}\nCombine: {{sectionSummaries}}';
    await fs.writeFile(transcriptionOverride, JSON.stringify({ ...legacyTranscription, promptTemplate: customizedPrompt }));
    assert.equal((await require(configModule).loadWorkflowDefinitions()).find((item) => item.id === 'transcribe-audio').promptTemplate, customizedPrompt);
    await fs.writeFile(transcriptionOverride, JSON.stringify({ ...transcription, inputs: [{ id: 'text', label: 'Unsupported' }] }));
    await assert.rejects(listActions(), /guarded interactive Action/);
    await fs.rm(transcriptionOverride);
    assert.ok(definitions.find((item) => item.id === 'review-changes').followUps.includes('fixInChat'));
    const overrides = path.join(configPath, 'custom.yml');
    const write = async (title) => fs.writeFile(overrides, JSON.stringify({ workflows: [
      workflow(target.id, title), workflow('workspace-custom', 'Workspace custom')
    ] }));
    await write('Workspace override');
    const merged = await listActions();
    assert.equal(merged.length, bundled.length + 1);
    assert.equal(merged.filter((action) => action.id === target.id).length, 1);
    assert.equal(merged.find((action) => action.id === target.id).title, 'Workspace override');
    assert.equal(merged.find((action) => action.id === 'workspace-custom').inputs[0].id, 'text');
    await write('Changed without reload');
    assert.equal((await listActions()).find((action) => action.id === target.id).title, 'Changed without reload');
    await fs.rm(overrides);
    assert.equal((await listActions()).find((action) => action.id === target.id).title, target.title);

    const starterOverrides = path.join(configPath, 'starter-overrides.yml');
    await fs.writeFile(starterOverrides, JSON.stringify({
      workflows: [
        { id: 'review-commit', title: 'Workspace Commit Review', description: 'Override', type: 'review-commit', inputs: [] },
        { id: 'plan-next-steps', title: 'Workspace Plan', description: 'Override', type: 'plan-next-steps', inputs: [] }
      ]
    }));
    const normalizedOverrides = await require(configModule).loadWorkflowDefinitions();
    const reviewCommitOverride = normalizedOverrides.find((item) => item.id === 'review-commit');
    assert.equal(reviewCommitOverride.inputs[0].type, 'git-commit-context');
    assert.ok(reviewCommitOverride.followUps.includes('fixInChat'));
    assert.ok(reviewCommitOverride.promptTemplate?.includes('{{selectedCommits}}'));
    const planOverride = normalizedOverrides.find((item) => item.id === 'plan-next-steps');
    assert.equal(planOverride.inputs[0].type, 'run-output-context');
    assert.ok(planOverride.promptTemplate?.includes('{{sourceOutput}}'));
    await fs.rm(starterOverrides);

    assert.deepEqual(warnings, []);
  } finally {
    Module._load = originalLoad;
    delete require.cache[configModule];
    delete require.cache[serviceModule];
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
