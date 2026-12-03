import * as path from "node:path";

const active = new Map<string, string>();

export function repositoryKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Workspace repository discovery returns real paths. Hold this through the last Git write.
export function acquireRepositoryOperation(root: string, action: string): () => void {
  const key = repositoryKey(root);
  const current = active.get(key);
  if (current) throw new Error(`${current} is already running for this repository: ${root}.`);
  active.set(key, action);
  return () => { active.delete(key); };
}
