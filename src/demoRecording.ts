export const demoCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const sha256 = /^[0-9a-f]{64}$/i;

export interface DemoRecording {
  commit: string;
  sha256?: string;
  extension?: string;
}

export interface DemoGitHubRepository {
  owner: string;
  repo: string;
  pullNumber?: number;
}

export function isDemoGitHubRepository(value: unknown): value is DemoGitHubRepository {
  if (!value || typeof value !== "object") return false;
  const { owner, repo, pullNumber } = value as Partial<DemoGitHubRepository>;
  return typeof owner === "string" && /^[a-z0-9][a-z0-9-]*$/i.test(owner)
    && typeof repo === "string" && /^[a-z0-9_.-]+$/i.test(repo) && repo !== "." && repo !== ".."
    && (pullNumber === undefined || (Number.isSafeInteger(pullNumber) && pullNumber > 0));
}

export function isDemoRecording(value: unknown): value is DemoRecording {
  if (!value || typeof value !== "object") return false;
  const { commit, sha256: digest, extension } = value as Partial<DemoRecording>;
  return typeof commit === "string" && demoCommitId.test(commit)
    && ((digest === undefined && extension === undefined)
      || (typeof digest === "string" && sha256.test(digest) && typeof extension === "string" && extension.trim().length > 0));
}
