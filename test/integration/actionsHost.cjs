const assert = require('node:assert/strict');
const vscode = require('vscode');

// VS Code loads this module through --extensionTestsPath in a disposable extension host.
exports.run = async () => {
  const extension = vscode.extensions.getExtension('cmsis-dev.cmsis-dev');
  assert.ok(extension, 'CMSIS-Dev must be installed in the test host');
  await extension.activate();
  assert.equal(extension.packageJSON.contributes.chatParticipants, undefined);
  const commands = await vscode.commands.getCommands(true);
  for (const { command } of extension.packageJSON.contributes.commands) {
    assert.ok(commands.includes(command), `Missing command ${command}`);
  }
  for (const alias of ['attachRunOutputToChat', 'fixInChatForActiveOutput', 'executeRunOutputInChat']) {
    assert.ok(commands.includes(`cmsisDev.${alias}`), `Missing compatibility command ${alias}`);
  }
  assert.ok(commands.includes('cmsisDev.continueRebaseInChat'));
  assert.ok(commands.includes('cmsisDev.configureCodexActions'));
  assert.ok(!commands.some((command) => /^cmsisDev\..*InCodex$/.test(command)));
  await vscode.commands.executeCommand('cmsisDev.refreshRuns');
  const result = await vscode.lm.invokeTool('cmsisDevActions', { input: { operation: 'list' } });
  const catalog = JSON.parse(result.content.find((part) => part instanceof vscode.LanguageModelTextPart).value);
  assert.equal(catalog.status, 'completed');
  const ids = catalog.actions.map((action) => action.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['create-demo', 'start-work', 'commit-changes', 'review-changes', 'transcribe-audio']) {
    assert.ok(ids.includes(id), `Expected registered Action ${id}`);
  }
  assert.ok(!ids.includes('plan-next-steps'), 'follow-ups are omitted from standalone Actions');
  console.log('CMSIS-Dev command registration and native Actions discovery passed.');
};
