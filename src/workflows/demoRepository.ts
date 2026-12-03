import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { demoCommitId, isDemoGitHubRepository, type DemoGitHubRepository } from "../demoRecording";
import { runGitCommand, tryRunGitCommand } from "../localGitCore";

type GitRequest = { token?: string; signal?: AbortSignal; requireHistory?: boolean };

export function parseDemoGitHubRepository(value: string): DemoGitHubRepository | undefined {
  const match = /^(https:\/\/github\.com\/)?([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)\/?$/i.exec(value.trim());
  if (!match) return;
  const remote = { owner: match[2], repo: match[1] ? match[3].replace(/\.git$/i, "") : match[3] };
  if (isDemoGitHubRepository(remote)) return remote;
}

export async function localDemoCommit(root: string | undefined, ref: string): Promise<string | undefined> {
  if (!root) return;
  const value = (await tryRunGitCommand(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]))?.trim();
  return value && demoCommitId.test(value) ? value : undefined;
}

async function githubGit(
  root: string, remote: DemoGitHubRepository, operation: string, args: string[], refs: string[], request: GitRequest
) {
  if (!isDemoGitHubRepository(remote)) throw new Error("Choose a valid GitHub repository for the demo.");
  const url = `https://github.com/${remote.owner}/${remote.repo}.git`;
  const config = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false"];
  const { token, signal } = request;
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), `cmsis-demo-empty-config-${randomUUID()}`),
    GIT_CONFIG_PARAMETERS: "",
    GIT_CONFIG_COUNT: token ? "1" : "0",
    ...(token ? {
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
    } : {})
  };
  if (!token) config.push("-c", "credential.https://github.com.helper=!gh auth git-credential");
  return runGitCommand(root, [...config, operation, ...args, url, ...refs], { env, signal, timeoutMs: 120_000 });
}

export async function resolveRemoteDemoRef(
  root: string, remote: DemoGitHubRepository, ref: string, request: GitRequest
): Promise<string> {
  if (/[\s*?\[]/.test(ref)) throw new Error("Specify an exact GitHub branch or tag.");
  const refs = ref === "HEAD" || ref.startsWith("refs/") ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`];
  const wanted = refs.flatMap((name) => name.startsWith("refs/tags/") ? [`${name}^{}`, name] : [name]);
  const result = await githubGit(root, remote, "ls-remote", ["--exit-code"], wanted, request);
  const advertised = new Map(result.trim().split(/\r?\n/).map((line) => {
    const [sha, name] = line.split("\t");
    return [name, sha] as const;
  }));
  const commit = wanted.map((name) => advertised.get(name)).find((sha) => sha && demoCommitId.test(sha));
  if (!commit) throw new Error(`GitHub did not advertise revision ${JSON.stringify(ref)}.`);
  return commit;
}

export async function openDemoGitRepository(
  checkout: string | undefined, remote: DemoGitHubRepository | undefined,
  head: string, base: string | undefined, request: GitRequest
): Promise<{ root: string; dispose?: () => Promise<void> }> {
  const commits = [...new Set(base ? [head, base] : [head])];
  if (checkout && (await Promise.all(commits.map((sha) => localDemoCommit(checkout, sha)))).every(Boolean)) {
    const shallow = remote && request.requireHistory
      && (await tryRunGitCommand(checkout, ["rev-parse", "--is-shallow-repository"]))?.trim() === "true";
    if (!shallow && (!base || !remote || await tryRunGitCommand(checkout, ["merge-base", base, head]))) {
      return { root: checkout };
    }
  }
  if (!remote) throw new Error("This recording needs Git history unavailable in the checkout. Supply a GitHub repository or open a checkout containing the pinned revision.");

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmsis-demo-git-"));
  const dispose = () => fs.rm(root, { recursive: true, force: true });
  try {
    if (!commits.every((commit) => demoCommitId.test(commit))) throw new Error("The demo needs pinned commit IDs.");
    await runGitCommand(root, ["init", "--bare", "--template="], { signal: request.signal });
    const fetchRefs = (refs: string[]) => githubGit(root, remote, "fetch",
      ["--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"], refs, request);
    try {
      await fetchRefs(commits);
    } catch (error) {
      if (!remote.pullNumber || request.signal?.aborted) throw error;
      await fetchRefs([`refs/pull/${remote.pullNumber}/head`]);
      const missing = (await Promise.all(commits.map(async (sha) => await localDemoCommit(root, sha) ? undefined : sha)))
        .filter((sha) => sha !== undefined);
      if (missing.length) await fetchRefs(missing);
    }
    if (!(await Promise.all(commits.map((sha) => localDemoCommit(root, sha)))).every(Boolean)) {
      throw new Error("GitHub did not return the pinned revision.");
    }
    return { root, dispose };
  } catch (error) {
    await dispose().catch(() => undefined);
    throw new Error(`Could not fetch the demo revision from ${remote.owner}/${remote.repo}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
