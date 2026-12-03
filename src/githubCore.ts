import { isSensitiveRepositoryPath, omittedSensitiveContent } from "./reviewPaths";
import * as https from "node:https";
import { IssueComment, IssueSummary, PullRequestFile, PullRequestSummary } from "./types";

export interface GitHubRequestOptions {
  token?: string;
  signal?: AbortSignal;
}

export interface CreatedPullRequest {
  number: number;
  htmlUrl: string;
  title: string;
}

export interface WorkflowRunSummary {
  id: number;
  name: string;
  displayTitle: string;
  htmlUrl: string;
  event: string;
  status: string;
  conclusion: string;
  headBranch: string;
  headSha: string;
  runNumber: number;
  attempt: number;
  actor: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRunJobSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string;
  startedAt: string;
  completedAt: string;
  steps: Array<{
    name: string;
    status: string;
    conclusion: string;
    number: number;
  }>;
}

export interface PullRequestReviewCommentInput {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface CreatedPullRequestReview {
  htmlUrl?: string;
  id?: number;
}

export function parseRepoFromRemote(remoteUrl: string): { owner: string; repo: string } | undefined {
  const remote = remoteUrl.trim();
  const url = URL.parse(remote.replace(/^git@github\.com:/i, "ssh://git@github.com/"));
  if (!url || !["https:", "ssh:"].includes(url.protocol) || url.hostname.toLowerCase() !== "github.com") return undefined;
  const match = /^\/([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)\/?$/i.exec(url.pathname);
  const repo = match?.[2].replace(/\.git$/i, "");
  return match && repo && repo !== "." && repo !== ".." ? { owner: match[1], repo } : undefined;
}

export function parseWorkflowRunUrl(url: string): { owner: string; repo: string; runId: number } | undefined {
  const match = url.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)(?:[/?#].*)?$/i);
  if (!match || match[2] === "." || match[2] === "..") {
    return undefined;
  }

  const runId = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(runId)) {
    return undefined;
  }

  return {
    owner: match[1],
    repo: match[2],
    runId
  };
}

export function parseQualifiedRepoNumber(value: string): { owner: string; repo: string; number: number } | undefined {
  const match = value.trim().match(/^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/);
  return parseMatchedRepoNumber(match);
}

export function parseQualifiedPrReference(value: string): { owner: string; repo: string; number: number } | undefined {
  const match = value.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/i);
  return parseMatchedRepoNumber(match) ?? parseQualifiedRepoNumber(value);
}

function parseMatchedRepoNumber(match: RegExpMatchArray | null): { owner: string; repo: string; number: number } | undefined {
  if (!match || match[2] === "." || match[2] === "..") return undefined;
  const number = Number(match[3]);
  return Number.isSafeInteger(number) ? { owner: match[1], repo: match[2], number } : undefined;
}

export async function listOpenPullRequests(
  owner: string,
  repo: string,
  options: GitHubRequestOptions = {}
): Promise<PullRequestSummary[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=30`;
  const payload = await getJson<unknown[]>(url, options.token, options.signal);
  return payload.map(pullRequestSummary);
}

export async function listRecentlyClosedPullRequests(
  owner: string, repo: string, options: GitHubRequestOptions = {}
): Promise<PullRequestSummary[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`;
  const recent: Array<{ closed_at?: string | null }> = [];
  // The API orders by update time. An older update cannot hide a newer closure.
  for (let page = 1; ; page++) {
    const batch = await getJson<Array<{ closed_at?: string | null; updated_at?: string }>>(
      `${url}&page=${page}`, options.token, options.signal);
    recent.push(...batch.filter((pull) => pull.closed_at));
    recent.sort((left, right) => (right.closed_at ?? "").localeCompare(left.closed_at ?? ""));
    recent.splice(10);
    const cutoff = recent.at(9)?.closed_at;
    const oldestUpdate = batch.at(-1)?.updated_at;
    if (batch.length < 30 || (cutoff && oldestUpdate && oldestUpdate < cutoff)) break;
  }
  return recent.map(pullRequestSummary);
}

function pullRequestSummary(pr: any): PullRequestSummary {
  return {
    number: pr.number,
    title: pr.title,
    htmlUrl: pr.html_url,
    author: pr.user?.login ?? "unknown",
    baseRef: pr.base?.ref ?? "",
    headRef: pr.head?.ref ?? "",
    baseSha: pr.base?.sha,
    headSha: pr.head?.sha,
    headOwner: pr.head?.repo?.owner?.login,
    headRepo: pr.head?.repo?.name,
    body: pr.body ?? ""
  };
}

export async function listOpenIssues(
  owner: string,
  repo: string,
  options: GitHubRequestOptions = {}
): Promise<IssueSummary[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=30`;
  const payload = await getJson<any[]>(url, options.token, options.signal);
  return payload.filter((issue) => !issue.pull_request).map(mapIssueSummary);
}

export async function listFailedWorkflowRuns(
  owner: string,
  repo: string,
  options: GitHubRequestOptions = {}
): Promise<WorkflowRunSummary[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs?status=completed&per_page=100`;
  const payload = await getJson<any>(url, options.token, options.signal);
  const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];

  return runs
    .filter((run: any) => typeof run?.conclusion === "string" && run.conclusion !== "success" && run.conclusion !== "skipped")
    .map(mapWorkflowRunSummary);
}

interface ActionsArtifact {
  id: number;
  name: string;
  expired: boolean;
  created_at?: string;
  digest?: string | null;
}

function artifactTarget(name: string): "linux" | "other" | "unknown" {
  const words = name.toLowerCase().split(/[^a-z0-9]+/);
  if (words.some((word) => /^(?:win(?:32|64|dows\d*)?|mac(?:os\d*)?|darwin|osx|freebsd|arm\d+|armv\d+[a-z]*|armhf|armel|aarch64|ia32|i[3-6]86)$/.test(word))
    || /(?:^|[^a-z0-9])(?:x86(?![_-]64)|(?:linux|ubuntu)[_. -]arm)(?:$|[^a-z0-9])/i.test(name)) return "other";
  return words.some((word) => /^(?:linux(?:64)?|ubuntu\d*|debian\d*|fedora\d*|centos\d*|rhel\d*)$/.test(word)) ? "linux" : "unknown";
}

export async function listLinuxVsixArtifactsForCommit(owner: string, repo: string, head: string, { token, signal }: GitHubRequestOptions) {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs`;
  const { workflow_runs: runs } = await getJson<{ workflow_runs: Array<{ id: number; name: string; head_sha: string }> }>(
    `${base}?head_sha=${encodeURIComponent(head)}&per_page=20`, token, signal
  );
  const results = await Promise.all(runs.filter((run) => run.head_sha === head).map(async (run) => {
    const url = `${base}/${run.id}`;
    const { artifacts } = await getJson<{ artifacts: ActionsArtifact[] }>(`${url}/artifacts?per_page=100`, token, signal)
      .catch(() => ({ artifacts: [] }));
    const packages = artifacts.filter(({ name, expired }) => !expired
      && /(?:^|[^a-z0-9])vsix(?:$|[^a-z0-9])/i.test(name)
      && !/(?:^|[^a-z0-9])(?:checksums?|sha256(?:sums?)?|sboms?|logs?|test[-_. ]reports?)(?:$|[^a-z0-9])/i.test(name))
      .map((artifact) => ({ artifact, target: artifactTarget(artifact.name) }));
    let linuxOnly = false;
    if (artifactTarget(run.name) !== "other" && packages.some(({ target }) => target === "unknown")) {
      // The artifact API does not associate an artifact with a job. Accept an
      // unlabelled VSIX only when all jobs that could have uploaded it are Linux.
      const { total_count: total, jobs } = await getJson<{
        total_count: number;
        jobs: Array<{ name: string; labels?: string[]; conclusion?: string | null }>;
      }>(`${url}/jobs?filter=all&per_page=100`, token, signal).catch(() => ({ total_count: 0, jobs: [] }));
      const ran = jobs.filter((job) => job.conclusion !== "skipped");
      linuxOnly = jobs.length === total && ran.length > 0
        && ran.every((job) => artifactTarget([job.name, ...(job.labels ?? [])].join(" ")) === "linux");
    }
    return packages.filter(({ target }) => target === "linux" || (target === "unknown" && linuxOnly))
      .map(({ artifact }) => ({ ...artifact, workflow: run.name, runId: run.id }));
  }));
  const seenNames = new Set<string>();
  const seenDigests = new Set<string>();
  return results.flat().sort((left, right) =>
    (right.created_at ?? "").localeCompare(left.created_at ?? "") || right.id - left.id
  ).flatMap((artifact) => {
    const name = artifact.name.trim().toLowerCase();
    const digest = artifact.digest?.toLowerCase();
    if (seenNames.has(name)) return [];
    seenNames.add(name);
    if (digest && seenDigests.has(digest)) return [];
    if (digest) seenDigests.add(digest);
    return [{
      name: artifact.name,
      workflow: artifact.workflow,
      url: `https://github.com/${owner}/${repo}/actions/runs/${artifact.runId}/artifacts/${artifact.id}`
    }];
  });
}

export async function listPullRequestClosingIssues(owner: string, repo: string, number: number, { token, signal }: GitHubRequestOptions) {
  if (!token) return [];
  const result = await postJson<{
    data?: { repository?: { pullRequest?: { closingIssuesReferences?: { nodes?: Array<{ url: string }> } } } };
    errors?: unknown[];
  }>("https://api.github.com/graphql", {
    query: "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { closingIssuesReferences(first: 50) { nodes { url } } } } }",
    variables: { owner, repo, number }
  }, token, signal);
  const issues = result.data?.repository?.pullRequest?.closingIssuesReferences?.nodes;
  if (!issues && result.errors?.length) throw new Error("GitHub could not load linked issues for the pull request.");
  return issues?.map(({ url }) => url) ?? [];
}

export async function getPullRequest(owner: string, repo: string, number: number, options: GitHubRequestOptions = {}): Promise<PullRequestSummary> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`;
  return pullRequestSummary(await getJson(url, options.token, options.signal));
}

export async function getIssue(owner: string, repo: string, number: number, options: GitHubRequestOptions = {}): Promise<IssueSummary> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`;
  const issue: any = await getJson(url, options.token, options.signal);
  if (issue.pull_request) {
    throw new Error(`GitHub issue request resolved to a pull request for ${owner}/${repo}#${number}.`);
  }

  return mapIssueSummary(issue);
}

function reviewFile(file: PullRequestFile & { previous_filename?: string }): PullRequestFile {
  const { filename, status, additions, deletions, changes, patch } = file;
  const sensitive = isSensitiveRepositoryPath(filename) || (file.previous_filename && isSensitiveRepositoryPath(file.previous_filename));
  return { filename, status, additions, deletions, changes, patch: sensitive ? omittedSensitiveContent : patch };
}

export async function getPullRequestFiles(
  owner: string,
  repo: string,
  number: number,
  options: GitHubRequestOptions & { allPages?: boolean } = {}
): Promise<PullRequestFile[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`;
  const files = await getJson<PullRequestFile[]>(url, options.token, options.signal);
  if (options.allPages && files.length === 100) {
    for (let page = 2; page <= 30; page++) {
      const batch = await getJson<PullRequestFile[]>(`${url}&page=${page}`, options.token, options.signal);
      files.push(...batch);
      if (batch.length < 100) break;
    }
  }
  return files.map(reviewFile);
}

/** The three-dot comparison uses the PR merge base, but neither end can move between requests. */
export async function getComparisonFiles(owner: string, repo: string, base: string, head: string, options: GitHubRequestOptions): Promise<PullRequestFile[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`;
  const comparison = await getJson<{ files?: PullRequestFile[] }>(url, options.token, options.signal);
  if (!Array.isArray(comparison.files)) throw new Error("GitHub did not return files for the selected base/head comparison.");
  return comparison.files.map(reviewFile);
}

export async function getIssueComments(
  owner: string,
  repo: string,
  number: number,
  options: GitHubRequestOptions = {}
): Promise<IssueComment[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments?per_page=100`;
  const comments = await getJson<any[]>(url, options.token, options.signal);
  return comments.map((comment) => ({
    author: comment.user?.login ?? "unknown",
    body: comment.body ?? "",
    createdAt: comment.created_at ?? "",
    htmlUrl: comment.html_url ?? ""
  }));
}

export async function getIssueReferences(
  owner: string,
  repo: string,
  number: number,
  options: GitHubRequestOptions = {}
): Promise<{ linkedPullRequests: string[]; relatedIssues: string[] }> {
  const linkedPullRequests = new Set<string>();
  const relatedIssues = new Set<string>();

  try {
    const timelineUrl = `https://api.github.com/repos/${owner}/${repo}/issues/${number}/timeline?per_page=100`;
    const timeline = await getJson<any[]>(timelineUrl, options.token, options.signal);

    for (const event of timeline) {
      const sourceIssue = event.source?.issue;
      if (!sourceIssue?.number || sourceIssue.number === number) {
        continue;
      }

      const label = `#${sourceIssue.number} ${sourceIssue.title ?? ""}`.trim();
      if (sourceIssue.pull_request) {
        linkedPullRequests.add(label);
      } else {
        relatedIssues.add(label);
      }
    }
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    // Timeline references are best-effort only.
  }

  return {
    linkedPullRequests: Array.from(linkedPullRequests).sort(),
    relatedIssues: Array.from(relatedIssues).sort()
  };
}

export async function getWorkflowRun(
  owner: string,
  repo: string,
  runId: number,
  options: GitHubRequestOptions = {}
): Promise<WorkflowRunSummary> {
  const run: any = await getJson(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`, options.token, options.signal);
  return mapWorkflowRunSummary(run);
}

export async function getWorkflowRunJobs(
  owner: string,
  repo: string,
  runId: number,
  options: GitHubRequestOptions = {}
): Promise<WorkflowRunJobSummary[]> {
  const payload: any = await getJson(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`, options.token, options.signal);
  const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
  return jobs.map((job: any) => ({
    id: job.id,
    name: job.name ?? `Job ${job.id}`,
    status: job.status ?? "",
    conclusion: job.conclusion ?? "",
    startedAt: job.started_at ?? "",
    completedAt: job.completed_at ?? "",
    steps: Array.isArray(job.steps)
      ? job.steps.map((step: any) => ({
          name: step.name ?? "",
          status: step.status ?? "",
          conclusion: step.conclusion ?? "",
          number: Number(step.number ?? 0)
        }))
      : []
  }));
}

export async function getWorkflowJobLog(
  owner: string,
  repo: string,
  jobId: number,
  options: GitHubRequestOptions = {}
): Promise<string> {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`;
  return getTextWithRedirect(url, options.token, options.signal);
}

export async function postPullRequestComment(
  owner: string,
  repo: string,
  number: number,
  body: string,
  options: GitHubRequestOptions = {}
): Promise<{ htmlUrl?: string; id?: number }> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments`;
  const response = await postJson<any>(url, { body }, options.token);
  return {
    htmlUrl: response.html_url,
    id: response.id
  };
}

export async function createPullRequestReview(
  owner: string,
  repo: string,
  number: number,
  payload: {
    body: string;
    commitId?: string;
    comments?: PullRequestReviewCommentInput[];
    event?: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  },
  options: GitHubRequestOptions = {}
): Promise<CreatedPullRequestReview> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/reviews`;
  const response = await postJson<any>(
    url,
    {
      body: payload.body,
      commit_id: payload.commitId,
      event: payload.event ?? "COMMENT",
      comments: payload.comments ?? []
    },
    options.token
  );
  return {
    htmlUrl: response.html_url,
    id: response.id
  };
}

export async function createPullRequest(
  owner: string,
  repo: string,
  payload: {
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
  },
  options: GitHubRequestOptions = {}
): Promise<CreatedPullRequest> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls`;
  const response = await postJson<any>(
    url,
    {
      title: payload.title,
      body: payload.body,
      head: payload.head,
      base: payload.base,
      draft: payload.draft ?? false
    },
    options.token
  );

  return {
    number: response.number,
    htmlUrl: response.html_url,
    title: response.title ?? payload.title
  };
}

function mapIssueSummary(issue: any): IssueSummary {
  return {
    number: issue.number,
    title: issue.title ?? "",
    htmlUrl: issue.html_url,
    author: issue.user?.login ?? "unknown",
    body: issue.body ?? "",
    state: issue.state ?? "open",
    labels: Array.isArray(issue.labels)
      ? issue.labels
          .map((label: any) => (typeof label === "string" ? label : label?.name))
          .filter((label: string | undefined): label is string => Boolean(label))
      : [],
    assignees: Array.isArray(issue.assignees)
      ? issue.assignees
          .map((assignee: any) => assignee?.login)
          .filter((assignee: string | undefined): assignee is string => Boolean(assignee))
      : [],
    commentsCount: Number(issue.comments ?? 0)
  };
}

function mapWorkflowRunSummary(run: any): WorkflowRunSummary {
  return {
    id: run.id,
    name: run.name ?? `Run ${run.id ?? "unknown"}`,
    displayTitle: run.display_title ?? run.name ?? `Run ${run.id ?? "unknown"}`,
    htmlUrl: run.html_url ?? "",
    event: run.event ?? "",
    status: run.status ?? "",
    conclusion: run.conclusion ?? "",
    headBranch: run.head_branch ?? "",
    headSha: run.head_sha ?? "",
    runNumber: Number(run.run_number ?? 0),
    attempt: Number(run.run_attempt ?? 0),
    actor: run.actor?.login ?? "unknown",
    createdAt: run.created_at ?? "",
    updatedAt: run.updated_at ?? ""
  };
}

async function getJson<T>(url: string, token?: string, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: buildHeaders(token), signal }, (response) => {
      response.on("error", reject);
      let data = "";
      response.on("data", (chunk) => {
        data += chunk;
      });
      response.on("end", () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`GitHub API request failed (${response.statusCode ?? "unknown"}): ${data}`));
          return;
        }

        try {
          resolve(JSON.parse(data) as T);
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on("error", reject);
  });
}

async function getTextWithRedirect(
  url: string,
  token?: string,
  signal?: AbortSignal,
  redirectsRemaining = 5,
  trustedOrigin?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error(`Invalid URL for GitHub log request: ${url}`));
      return;
    }
    if (parsedUrl.protocol !== "https:") {
      reject(new Error(`Unsupported protocol for GitHub log request: ${parsedUrl.protocol}`));
      return;
    }

    const initialOrigin = trustedOrigin ?? parsedUrl.origin;
    const sameOrigin = parsedUrl.origin === initialOrigin;
    const headers = sameOrigin ? buildHeaders(token) : { "User-Agent": "CMSIS-Dev" };

    const request = https.get(parsedUrl.toString(), { headers, signal }, (response) => {
      const statusCode = response.statusCode ?? 0;
      const location = response.headers.location;

      if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
        if (redirectsRemaining <= 0) {
          response.resume();
          reject(new Error(`GitHub log request exceeded redirect limit for ${url}`));
          return;
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, parsedUrl);
        } catch {
          response.resume();
          reject(new Error(`Invalid redirect URL in GitHub log response: ${location}`));
          return;
        }

        response.resume();
        void getTextWithRedirect(
          nextUrl.toString(),
          nextUrl.origin === initialOrigin ? token : undefined,
          signal,
          redirectsRemaining - 1,
          initialOrigin
        ).then(resolve, reject);
        return;
      }

      response.on("error", reject);
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        data += chunk;
      });
      response.on("end", () => {
        if (statusCode < 200 || statusCode >= 300) {
          reject(new Error(`GitHub API request failed (${statusCode || "unknown"}): ${data}`));
          return;
        }

        resolve(data);
      });
    });

    request.on("error", reject);
  });
}

async function postJson<T>(url: string, payload: unknown, token?: string, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const request = https.request(
      url,
      {
        method: "POST",
        signal,
        headers: {
          ...buildHeaders(token),
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data)
        }
      },
      (response) => {
        let responseData = "";
        response.on("data", (chunk) => {
          responseData += chunk;
        });
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`GitHub API request failed (${response.statusCode ?? "unknown"}): ${responseData}`));
            return;
          }

          try {
            resolve(JSON.parse(responseData) as T);
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    request.on("error", reject);
    request.write(data);
    request.end();
  });
}

function buildHeaders(token?: string): Record<string, string> {
  return {
    "User-Agent": "CMSIS-Dev",
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
}
