const test = require('node:test');
const assert = require('node:assert/strict');
const { interactiveActionCatalog, completeInteractiveAction, startWorkActionDefinition, autoRebaseActionDefinition, transcribeAudioActionDefinition, createDemoActionDefinition } = require('../out/actionDefinitions');
const { workflowSchema, workflowDocumentSchema } = require('../out/workflowSchema');

test('guarded workflow definitions allow presentation overrides but enforce exact distinct input contracts', () => {
  const configured = { ...startWorkActionDefinition, title: 'Workspace start', inputs: [...startWorkActionDefinition.inputs].reverse() };
  const definitions = interactiveActionCatalog([configured]);
  assert.equal(definitions.get('start-work').title, 'Workspace start');
  assert.equal(definitions.get('auto-rebase'), autoRebaseActionDefinition);
  for (const change of [
    { type: 'prompt' },
    { inputs: [configured.inputs[0], configured.inputs[0]] },
    { inputs: [{ ...configured.inputs[0], type: 'github-issue-context' }, configured.inputs[1]] },
    { inputs: [{ id: 'command', type: 'text' }, configured.inputs[1]] }
  ]) assert.throws(() => completeInteractiveAction({ ...configured, ...change }), /guarded interactive Action/);
});

test('transcription supports guarded zero-input YAML, presentation overrides and native fallback', () => {
  const configured = { ...transcribeAudioActionDefinition, title: 'Workspace recording', description: 'Capture media' };
  assert.equal(completeInteractiveAction(configured).title, configured.title);
  assert.equal(interactiveActionCatalog([]).get(configured.id), transcribeAudioActionDefinition);
  for (const change of [{ type: 'prompt' }, { inputs: [{ id: 'text', label: 'Text' }] }]) {
    assert.throws(() => completeInteractiveAction({ ...configured, ...change }), /guarded interactive Action/);
  }
  for (const document of [configured, { workflow: configured }, { workflows: [configured, startWorkActionDefinition] }]) {
    assert.equal(workflowDocumentSchema.safeParse(document).success, true);
  }
  for (const change of [
    { id: 'custom', type: 'prompt' }, { type: 'prompt' }, { id: 'custom' },
    { inputs: [{ id: 'text', label: 'Text' }] },
    { type: 'prompt', inputs: [{ id: 'text', label: 'Text' }] }
  ]) assert.equal(workflowSchema.safeParse({ ...configured, ...change }).success, false);
  assert.equal(workflowSchema.safeParse({ ...configured, id: 'commit-changes', type: 'prompt', inputs: [{ id: 'text', label: 'Text' }] }).success, false);
  assert.equal(workflowSchema.safeParse({ ...startWorkActionDefinition, title: 'Custom Start Work' }).success, true);
  assert.equal(workflowSchema.safeParse({ ...startWorkActionDefinition, type: 'prompt' }).success, false);
  assert.equal(workflowSchema.safeParse({ ...autoRebaseActionDefinition, inputs: [{ id: 'rootPath', label: 'Root', type: 'text' }] }).success, false);
  assert.equal(workflowSchema.safeParse({ id: 'review-commit', title: 'Commit Review', description: 'Override', type: 'review-commit', inputs: [] }).success, true);
  assert.equal(workflowSchema.safeParse({ id: 'plan-next-steps', title: 'Plan', description: 'Override', type: 'plan-next-steps', inputs: [] }).success, true);
  assert.equal(workflowSchema.safeParse({ ...configured, id: 'custom', type: 'prompt', inputs: [{ id: 'text', label: 'Text' }] }).success, true);
});

test('existing Create Demo overrides discover the optional storyboard inputs', () => {
  const configured = {
    ...createDemoActionDefinition,
    title: 'Workspace demo',
    inputs: createDemoActionDefinition.inputs.filter((input) => input.required !== false)
  };
  assert.equal(workflowSchema.safeParse(configured).success, true);
  assert.deepEqual(completeInteractiveAction(configured), {
    ...configured, inputs: createDemoActionDefinition.inputs
  });
  for (const input of [{ id: 'issues', label: 'Issue', type: 'github-issue-context' }, { id: 'unexpected', label: 'Unexpected' }]) {
    const invalid = { ...configured, inputs: [...configured.inputs, input] };
    assert.equal(workflowSchema.safeParse(invalid).success, false);
    assert.throws(() => completeInteractiveAction(invalid), /guarded interactive Action/);
  }
});

test('editor and runtime agree on built-in workflows that inherit missing context inputs', () => {
  const { workflowDefinition, inheritsContextInput } = require('../.cmsis-dev/workflow.schema.json').definitions;
  assert.equal(workflowDefinition.then.properties.inputs.maxItems, 0);
  assert.equal(workflowDefinition.then.properties.id.const, 'transcribe-audio');
  assert.equal(workflowDefinition.then.properties.type.const, 'transcribe-audio');
  const empty = { id: 'custom', type: 'prompt', title: 'Custom', description: 'Custom', inputs: [] };
  assert.equal(workflowSchema.safeParse(empty).success, false);
  for (const kind of inheritsContextInput.enum) {
    assert.equal(workflowSchema.safeParse({ ...empty, type: kind }).success, true);
    assert.equal(workflowSchema.safeParse({ ...empty, id: kind }).success, true);
  }
  assert.deepEqual([...inheritsContextInput.enum].sort(), [...require('../out/workflowSchema').normalizedBuiltinWorkflowTypes].sort());
});
