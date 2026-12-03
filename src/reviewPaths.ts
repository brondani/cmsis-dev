// Paths whose contents are omitted from Git review and commit prompts.
export const omittedSensitiveContent = "[Sensitive file content omitted]";

export function isSensitiveRepositoryPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").toLowerCase();
  return /(^|\/)\.env(?:\.|$)|(?:^|[\/_.-])(?:credentials?|secrets?|tokens?|id_rsa|id_dsa|id_ed25519)(?:[\/_.-]|$)|\.(?:pem|p12|pfx|key)$/.test(normalized);
}
