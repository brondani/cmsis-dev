import type * as vscode from "vscode";

const GITHUB_TOKEN_KEY = "cmsis-dev-github-token";
const LANGUAGE_MODEL_PROVIDER_API_KEY = "cmsis-dev-openai-api-key";
const LEGACY_GITHUB_TOKEN_KEY = "cmsisDev.githubToken";
const LEGACY_LANGUAGE_MODEL_PROVIDER_API_KEY = "cmsisDev.languageModelProvider.apiKey";

let secretStorage: vscode.SecretStorage | undefined;

export async function initializeSecretStorage(storage: vscode.SecretStorage): Promise<void> {
  secretStorage = storage;
  // Bootstrap only at activation so clearing a credential does not immediately import it again.
  const results = await Promise.allSettled([
    initializeCredential(storage, GITHUB_TOKEN_KEY, LEGACY_GITHUB_TOKEN_KEY, process.env.GITHUB_TOKEN),
    initializeCredential(storage, LANGUAGE_MODEL_PROVIDER_API_KEY, LEGACY_LANGUAGE_MODEL_PROVIDER_API_KEY, process.env.OPENAI_API_KEY)
  ]);
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("Failed to initialize credentials in SecretStorage.");
  }
}

async function initializeCredential(
  storage: vscode.SecretStorage,
  key: string,
  legacyKey: string,
  environmentValue: string | undefined
): Promise<void> {
  if (normalizeCredential(await storage.get(key))) {
    return;
  }

  const legacyValue = normalizeCredential(await storage.get(legacyKey));
  const value = legacyValue ?? normalizeCredential(environmentValue);
  if (value) {
    await storage.store(key, value);
    if (legacyValue) {
      await storage.delete(legacyKey);
    }
  }
}

function normalizeCredential(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function requireSecretStorage(): vscode.SecretStorage {
  if (!secretStorage) {
    throw new Error("Secret storage is not initialized.");
  }
  return secretStorage;
}

export async function getGitHubToken(): Promise<string | undefined> {
  return normalizeCredential(await secretStorage?.get(GITHUB_TOKEN_KEY));
}

export async function setGitHubToken(token: string): Promise<void> {
  const storage = requireSecretStorage();
  await storage.store(GITHUB_TOKEN_KEY, token.trim());
  await storage.delete(LEGACY_GITHUB_TOKEN_KEY);
}

export async function clearGitHubToken(): Promise<void> {
  const storage = requireSecretStorage();
  await storage.delete(LEGACY_GITHUB_TOKEN_KEY);
  await storage.delete(GITHUB_TOKEN_KEY);
}

export async function getLanguageModelProviderApiKey(): Promise<string | undefined> {
  return normalizeCredential(await secretStorage?.get(LANGUAGE_MODEL_PROVIDER_API_KEY));
}

export async function setLanguageModelProviderApiKey(token: string): Promise<void> {
  const storage = requireSecretStorage();
  await storage.store(LANGUAGE_MODEL_PROVIDER_API_KEY, token.trim());
  await storage.delete(LEGACY_LANGUAGE_MODEL_PROVIDER_API_KEY);
}

export async function clearLanguageModelProviderApiKey(): Promise<void> {
  const storage = requireSecretStorage();
  await storage.delete(LEGACY_LANGUAGE_MODEL_PROVIDER_API_KEY);
  await storage.delete(LANGUAGE_MODEL_PROVIDER_API_KEY);
}
