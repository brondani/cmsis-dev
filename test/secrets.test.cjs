const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const githubKey = 'cmsis-dev-github-token';
const openaiKey = 'cmsis-dev-openai-api-key';
const legacyGithubKey = 'cmsisDev.githubToken';
const legacyOpenaiKey = 'cmsisDev.languageModelProvider.apiKey';

function loadSecrets() {
  const modulePath = require.resolve('../out/secrets');
  delete require.cache[modulePath];
  return require(modulePath);
}

async function withSecrets(run) {
  const previousEnvironment = new Map(['GITHUB_TOKEN', 'OPENAI_API_KEY'].map((key) => [key, process.env[key]]));
  delete process.env.GITHUB_TOKEN;
  delete process.env.OPENAI_API_KEY;
  const values = new Map();
  const writes = [];
  const storage = {
    get: async (key) => values.get(key),
    store: async (key, value) => { writes.push(['store', key]); values.set(key, value); },
    delete: async (key) => { writes.push(['delete', key]); values.delete(key); }
  };
  try {
    await run({ secrets: loadSecrets(), storage, values, writes });
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../out/secrets')];
  }
}

test('credential access before initialization preserves existing behavior', async () => {
  await withSecrets(async ({ secrets }) => {
    assert.equal(await secrets.getGitHubToken(), undefined);
    assert.equal(await secrets.getLanguageModelProviderApiKey(), undefined);
    for (const operation of [
      () => secrets.setGitHubToken('test-token'),
      () => secrets.clearGitHubToken(),
      () => secrets.setLanguageModelProviderApiKey('test-key'),
      () => secrets.clearLanguageModelProviderApiKey()
    ]) {
      await assert.rejects(operation, /Secret storage is not initialized/);
    }
  });
});

test('activation imports missing environment credentials into deterministic secret keys', async () => {
  await withSecrets(async ({ secrets, storage, values }) => {
    process.env.GITHUB_TOKEN = '  test-environment-token \n';
    process.env.OPENAI_API_KEY = '\t test-environment-key  ';
    await secrets.initializeSecretStorage(storage);
    assert.equal(values.get(githubKey), 'test-environment-token');
    assert.equal(values.get(openaiKey), 'test-environment-key');
    delete process.env.GITHUB_TOKEN;
    delete process.env.OPENAI_API_KEY;
    assert.equal(await secrets.getGitHubToken(), 'test-environment-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-environment-key');
  });
});

test('stored credentials win over legacy credentials and environment values', async () => {
  await withSecrets(async ({ secrets, storage, values, writes }) => {
    values.set(githubKey, ' test-saved-token ');
    values.set(openaiKey, ' test-saved-key ');
    values.set(legacyGithubKey, 'test-legacy-token');
    values.set(legacyOpenaiKey, 'test-legacy-key');
    process.env.GITHUB_TOKEN = 'test-environment-token';
    process.env.OPENAI_API_KEY = 'test-environment-key';
    await secrets.initializeSecretStorage(storage);
    assert.equal(await secrets.getGitHubToken(), 'test-saved-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-saved-key');
    assert.deepEqual(writes, []);
  });
});

test('legacy credentials migrate before environment fallback and are removed only after storing', async () => {
  await withSecrets(async ({ secrets, storage, values, writes }) => {
    values.set(legacyGithubKey, ' test-legacy-token ');
    values.set(legacyOpenaiKey, '\t test-legacy-key ');
    process.env.GITHUB_TOKEN = 'test-environment-token';
    process.env.OPENAI_API_KEY = 'test-environment-key';
    await secrets.initializeSecretStorage(storage);
    assert.equal(await secrets.getGitHubToken(), 'test-legacy-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-legacy-key');
    for (const [key, legacyKey] of [[githubKey, legacyGithubKey], [openaiKey, legacyOpenaiKey]]) {
      assert.equal(values.has(legacyKey), false);
      const stored = writes.findIndex(([operation, name]) => operation === 'store' && name === key);
      const deleted = writes.findIndex(([operation, name]) => operation === 'delete' && name === legacyKey);
      assert.ok(stored >= 0 && deleted > stored);
    }
  });
});

test('missing or blank credentials remain unconfigured without writing secrets', async () => {
  await withSecrets(async ({ secrets, storage, values, writes }) => {
    process.env.GITHUB_TOKEN = ' \n\t';
    await secrets.initializeSecretStorage(storage);
    assert.equal(await secrets.getGitHubToken(), undefined);
    assert.equal(await secrets.getLanguageModelProviderApiKey(), undefined);
    assert.equal(values.size, 0);
    assert.deepEqual(writes, []);
  });
});

test('blank stored credentials use independent legacy and environment fallbacks', async () => {
  await withSecrets(async ({ secrets, storage, values }) => {
    values.set(githubKey, ' \n');
    values.set(legacyGithubKey, 'test-legacy-token');
    values.set(openaiKey, '\t');
    values.set(legacyOpenaiKey, ' ');
    process.env.OPENAI_API_KEY = 'test-environment-key';
    await secrets.initializeSecretStorage(storage);
    assert.equal(await secrets.getGitHubToken(), 'test-legacy-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-environment-key');
  });
});

test('new extension instances reuse persisted credentials without environment variables', async () => {
  await withSecrets(async ({ secrets, storage, values }) => {
    await secrets.initializeSecretStorage(storage);
    await secrets.setGitHubToken(' test-manual-token ');
    await secrets.setLanguageModelProviderApiKey(' test-manual-key ');
    assert.equal(values.get(githubKey), 'test-manual-token');
    assert.equal(values.get(openaiKey), 'test-manual-key');
    const reloaded = loadSecrets();
    await reloaded.initializeSecretStorage({ ...storage });
    assert.equal(await reloaded.getGitHubToken(), 'test-manual-token');
    assert.equal(await reloaded.getLanguageModelProviderApiKey(), 'test-manual-key');
  });
});

test('explicit updates replace credentials and clear both old and new keys without immediate environment reimport', async () => {
  await withSecrets(async ({ secrets, storage, values }) => {
    process.env.GITHUB_TOKEN = 'test-environment-token';
    process.env.OPENAI_API_KEY = 'test-environment-key';
    await secrets.initializeSecretStorage(storage);
    values.set(legacyGithubKey, 'test-stale-token');
    values.set(legacyOpenaiKey, 'test-stale-key');
    await secrets.setGitHubToken(' test-updated-token ');
    await secrets.setLanguageModelProviderApiKey(' test-updated-key ');
    assert.equal(await secrets.getGitHubToken(), 'test-updated-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-updated-key');
    assert.equal(values.has(legacyGithubKey), false);
    assert.equal(values.has(legacyOpenaiKey), false);
    values.set(legacyGithubKey, 'test-stale-token');
    values.set(legacyOpenaiKey, 'test-stale-key');
    await secrets.clearGitHubToken();
    await secrets.clearLanguageModelProviderApiKey();
    assert.equal(values.size, 0);
    assert.equal(await secrets.getGitHubToken(), undefined);
    assert.equal(await secrets.getLanguageModelProviderApiKey(), undefined);
    await secrets.initializeSecretStorage(storage);
    assert.equal(await secrets.getGitHubToken(), 'test-environment-token');
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-environment-key');
  });
});

test('failed migration preserves the old secret and still finishes the other credential initialization', async () => {
  await withSecrets(async ({ secrets, storage, values }) => {
    values.set(legacyGithubKey, 'test-legacy-token');
    process.env.OPENAI_API_KEY = 'test-environment-key';
    const originalStore = storage.store;
    storage.store = async (key, value) => {
      if (key === githubKey) throw new Error('test-secret-error-not-for-user-output');
      await originalStore(key, value);
    };
    await assert.rejects(secrets.initializeSecretStorage(storage), {
      message: 'Failed to initialize credentials in SecretStorage.'
    });
    assert.equal(values.get(legacyGithubKey), 'test-legacy-token');
    assert.equal(values.has(githubKey), false);
    assert.equal(await secrets.getLanguageModelProviderApiKey(), 'test-environment-key');
  });
});

test('activation awaits credential initialization before registering the model provider and handles failures', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  const initialize = source.indexOf('await initializeSecretStorage(context.secrets)');
  const register = source.indexOf('const languageModelProvider = registerCmsisDevLanguageModelProvider(context)');
  assert.ok(initialize >= 0 && register > initialize);
  assert.match(source, /catch \{\s*vscode\.window\.showWarningMessage\("CMSIS-Dev could not initialize saved credentials\./);
});
