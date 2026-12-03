const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('Actions tree groups ordered steps, keeps custom workflows, and has stable theme-aware items without duplicates', async () => {
  const modulePath = require.resolve('../out/actionsProvider');
  const originalLoad = Module._load;
  const workflow = (id) => ({ id, type: id, title: id, description: `${id} description`, inputs: [{ id: 'text', label: 'Text' }] });
  const { startWorkActionDefinition, autoRebaseActionDefinition, transcribeAudioActionDefinition } = require('../out/actionDefinitions');
  const workflows = ['review-commit', 'create-pr', 'review-pr', 'review-changes', 'explain-issue', 'plan-next-steps', 'explain-ci-failure', 'custom'].map(workflow);
  workflows.push({ ...startWorkActionDefinition, title: 'Workspace Start Work' }, autoRebaseActionDefinition,
    { ...transcribeAudioActionDefinition, title: 'Workspace recording', description: 'Workspace transcription' });
  const mocks = {
    vscode: {
      TreeItem: class { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } },
      TreeItemCollapsibleState: { None: 0, Expanded: 2 },
      EventEmitter: class { event = () => {}; fire() {} },
      ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
      ThemeColor: class { constructor(id) { this.id = id; } }
    },
    './workflowConfig': { loadWorkflowDefinitions: async () => workflows }
  };
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === modulePath && Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  try {
    const provider = new (require(modulePath).ActionsProvider)();
    const groups = await provider.getChildren();
    assert.deepEqual(groups.map((group) => group.label), ['Development', 'Investigation', 'Operations', 'Collaboration', 'Utilities', 'Custom Actions']);
    assert.deepEqual(groups.map((group) => group.id), ['development', 'investigation', 'operations', 'collaboration', 'utilities', 'custom'].map((id) => `cmsisDev.actions.${id}`));
    const groupedChildren = await Promise.all(groups.map((group) => provider.getChildren(group)));
    assert.deepEqual(groupedChildren.map((items) => items.map((item) => item.workflow.id)), [
      ['start-work', 'review-changes', 'commit-changes', 'create-pr'],
      ['explain-issue', 'explain-ci-failure'], ['auto-rebase'], ['review-pr', 'review-commit'],
      ['transcribe-audio', 'create-demo'], ['custom']
    ]);
    assert.deepEqual(groups.map((group) => group.iconPath.color.id), ['charts.green', 'charts.blue', 'charts.orange', 'charts.yellow', 'charts.purple', 'foreground']);
    groupedChildren.forEach((items, index) => assert.ok(items.every((item) => item.iconPath.color.id === groups[index].iconPath.color.id)));
    const children = groupedChildren.flat();
    assert.deepEqual(provider.getWorkflows().map((item) => item.id), children.map((item) => item.workflow.id));
    assert.equal(new Set(children.map((item) => item.id)).size, children.length);
    assert.equal(children.filter((item) => item.workflow?.id === 'start-work').length, 1);
    assert.equal(children[0].label, 'Workspace Start Work');
    assert.ok(children.every((item) => item.iconPath && item.tooltip && item.command));
    assert.equal((await provider.getChildren(children[0])).length, 0);
    const transcription = children.find((item) => item.workflow?.id === 'transcribe-audio');
    assert.equal(transcription.label, 'Workspace recording');
    assert.equal(transcription.description, 'Workspace transcription');
    assert.equal(transcription.command.command, 'cmsisDev.runActionInChat');
    assert.equal(transcription.command.arguments[0], transcription.workflow);
    assert.equal(transcription.contextValue, 'cmsisDev.action');
    assert.equal(transcription.iconPath.id, 'mic');
    assert.equal(transcription.iconPath.color.id, 'charts.purple');
    assert.equal(groups.find((group) => group.label === 'Utilities').iconPath.id, 'tools');
    assert.equal(children.find((item) => item.workflow.id === 'create-demo').iconPath.id, 'device-camera-video');
    assert.equal(provider.getWorkflows().filter((item) => item.id === 'transcribe-audio').length, 1);
    assert.equal(children.find((item) => item.workflow?.id === 'custom').command.command, 'cmsisDev.runActionInChat');
    assert.equal(provider.getWorkflows()[0].id, 'start-work');
    assert.equal(provider.getWorkflows().filter((item) => item.id === 'auto-rebase').length, 1);
    assert.deepEqual((await provider.getChildren()).map((group) => group.id), groups.map((group) => group.id));

    workflows[workflows.findIndex((item) => item.id === 'start-work')] = {
      id: 'start-work',
      type: 'prompt',
      title: 'Broken Start Work Override',
      description: 'Invalid contract',
      inputs: [{ id: 'bad', label: 'Bad' }]
    };
    await provider.refresh();
    assert.equal(provider.getWorkflows()[0].id, 'start-work');
    assert.equal(provider.getWorkflows()[0].title, 'Start Work', 'falls back to built-in definition instead of blanking the Actions tree');
  } finally { Module._load = originalLoad; delete require.cache[modulePath]; }
});
