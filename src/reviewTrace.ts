import { tryRunGitCommand } from "./localGitCore";
import type { RepositoryReviewFile } from "./reviewContext";

// Look for names attached to a changed operation, not words in diff headers, comments or filenames.
const ignored = new Set([
  "if else for while switch case catch try finally return throw new this self super const let var def function async await void public private protected static class interface export import from true false null undefined string number boolean",
  "get set then push map Error Promise constructor type id value name path file body text content length trim split join",
  "require test describe expect assert equal deepEqual strictEqual match ok rejects throws"
].join(" ").split(" "));
const identifier = /\b[A-Za-z_][\w]*\b/g;
const documentationPath = /\.(?:mdx?|rst|adoc)$/i;
const testPath = /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)|[._-](?:test|spec)\.[^/]+$/i;
const declaration = /(?:\b(?:function|def|fn|get|set)\s+|^\s*(?:(?:export|public|private|protected|static|async|override)\s+)*)([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?::[^;{}]+)?\s*[{:]|\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/;
const signature = /\b(?:async|await|public|export|interface|virtual|override|yield)\b|(?:queue|schedul|defer|ready|lock|emit|dispatch|cancel|clear|reset|delete|persist|write|disable)|\b\w+(?:\.\w+)+\s*=(?!=)|^\s*\w+\s*=(?!=)|\b\w+\s*=\s*(?:null|undefined|None|new\b)/i;
const MAX_NAMES = 24;
const MAX_SITES = 32;
const MAX_PATCH = 12_000;

function callable(line: string): string | undefined {
  const match = declaration.exec(line);
  const name = match?.[1] ?? match?.[2];
  return name && !ignored.has(name) ? name : undefined;
}

function codeOnly(line: string): string {
  return /^\s*(?:#|\/\*|\*)/.test(line) ? "" : line.replace(/\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

function operationNames(code: string): string[] {
  return [...code.matchAll(identifier)].filter(({ 0: name, index }) => !ignored.has(name) && name.length > 1 && (
    /(?:\.|->|::)\s*$/.test(code.slice(0, index)) || /^\s*(?:\(|=(?!=)|;|\.(?:clear|delete)\b)/.test(code.slice(index + name.length))
  )).map(([name]) => name);
}

interface Lead { path: string; line: number; names: string[] }
const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$/gm;

function leadsFor(file: RepositoryReviewFile, source?: string[]): Lead[] {
  if (documentationPath.test(file.path)) return [];
  const patch = (file.patch ?? "").slice(0, MAX_PATCH);
  const hunks = [...patch.matchAll(hunkHeader)];
  const leads: Lead[] = [];
  for (const [i, hunk] of hunks.entries()) {
    const header = hunk[3];
    const body = patch.slice(hunk.index + hunk[0].length, hunks[i + 1]?.index).replace(/^\r?\n/, "").split(/\r?\n/);
    const changes = body.filter(line => /^[+-]/.test(line)).map(line => codeOnly(line.slice(1)));
    const first = body.findIndex(line => /^[+-]/.test(line));
    if (first < 0) continue;
    const line = Math.max(1, Number(hunk[1]) + first);
    const nearby = source?.slice(Math.max(0, line - 24), line).reverse() ?? [];
    const owner = [...nearby, header.trim(), ...body.slice(0, first).reverse().map(s => s.slice(1))].map(callable).find(Boolean);
    if (!changes.some(s => s.trim())) continue;
    if (!owner && !changes.some(s => signature.test(s) || callable(s) || (/\b(?:if|unless|assert|return)\b/.test(s) && operationNames(s).length)) && !signature.test(codeOnly(header))) continue;
    const names = new Set<string>();
    if (owner) names.add(owner);
    for (const s of changes) {
      const name = callable(s);
      if (name) names.add(name);
      for (const symbol of operationNames(s)) names.add(symbol);
    }
    leads.push({ path: file.path, line, names: [...names] });
  }
  return leads;
}

export function hasBehavioralLead(file: RepositoryReviewFile): boolean {
  return leadsFor(file).length > 0;
}

interface TraceSource { content?: string; skippedReason?: string; truncated?: boolean }
interface Site { path: string; line: number; text: string }

function sourceLines(source: TraceSource): string[] | undefined {
  if (source.content === undefined) return undefined;
  const lines = source.content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export async function buildReviewTrace(
  files: RepositoryReviewFile[], revision: string, repoRoot: string | undefined, tracked: Set<string>,
  read: (path: string) => Promise<TraceSource>
): Promise<string[]> {
  const leads: Lead[] = [];
  const gaps = new Set<string>();
  const changedSources = new Map<string, string[]>();
  const hunkRanges = new Map<string, Array<{ start: number; end: number }>>();
  for (const file of files) {
    const source = await read(file.path);
    const lines = sourceLines(source);
    if (lines) changedSources.set(file.path, lines);
    hunkRanges.set(file.path, [...(file.patch ?? "").slice(0, MAX_PATCH).matchAll(hunkHeader)].map(hunk => ({
      start: Number(hunk[1]), end: Number(hunk[1]) + Number(hunk[2] ?? 1)
    })));
    if (!lines || !file.patch?.includes("@@")) gaps.add(`${file.path}: changed implementation or textual hunk unavailable; what behavior changed here?`);
    if (source.truncated) gaps.add(`${file.path}: source truncated; later guards, consumers and tests are unverified.`);
    if ((file.patch?.length ?? 0) > MAX_PATCH) gaps.add(`${file.path}: later hunks not searched for callers, consumers or tests.`);
    leads.push(...leadsFor(file, lines));
  }
  // Round-robin prevents a long first hunk from consuming every symbol slot.
  const implementationLeads = leads.filter(lead => lead.names.length && !testPath.test(lead.path));
  const searchLeads = implementationLeads.length ? implementationLeads : leads;
  const names = new Set<string>();
  for (let n = 0; searchLeads.some(lead => lead.names.length > n) && names.size < MAX_NAMES; n++) {
    for (const lead of searchLeads) if (lead.names[n] && names.size < MAX_NAMES) names.add(lead.names[n]);
  }
  for (const lead of searchLeads) {
    if (!lead.names.length || lead.names.some(name => !names.has(name))) gaps.add(`${lead.path}:${lead.line}: which callers or consumers exercise the remaining changed operations? Symbol selection bounded.`);
  }

  const blocks: string[] = [];
  const covered = new Map<string, Set<number>>();
  const next = new Set<string>();
  const search = async (terms: Set<string>, follow: boolean, limit: number) => {
    if (!terms.size) return;
    const sites: Site[] = [];
    const words = new RegExp(`\\b(?:${[...terms].join("|")})\\b`, "g");
    if (repoRoot && tracked.size) {
      // Exclude import/comment matches before Git applies its per-file limit.
      const args = ["grep", "--no-color", "--full-name", "-I", "-n", "-z", "-E", "-m", "16", "-e",
        `(^|[^[:alnum:]_])(${[...terms].join("|")})([^[:alnum:]_]|$)`, "--and", "--not", "-e",
        "^[[:space:]]*(import[[:space:]]|from[[:space:]]|//|/\\*|\\*|#)", revision, "--"];
      const output = await tryRunGitCommand(repoRoot, args);
      if (output === undefined) gaps.add(`No snapshot search result for ${[...terms].join(", ")}; callers and tests not established.`);
      for (const record of (output ?? "").split("\n")) {
        const [prefixed, number, text] = record.split("\0");
        const path = prefixed.slice(revision.length + 1);
        if (text !== undefined && prefixed.startsWith(`${revision}:`) && tracked.has(path)) sites.push({ path, line: Number(number), text });
      }
    } else {
      gaps.add(`No repository-wide search at ${revision}; which unchanged callers, producers or tests reference ${[...terms].join(", ")}?`);
      for (const [path, lines] of changedSources) lines.forEach((text, i) => { if (text.match(words)) sites.push({ path, line: i + 1, text }); });
    }

    // Prefer executable uses over imports and already visible changed lines. Interleave paths so a
    // prolific implementation cannot displace every consumer or test.
    const outside = new Map<string, Array<Site & { score: number }>>();
    const inside = new Map<string, Array<Site & { score: number }>>();
    const matchedPaths = new Map<string, Set<string>>();
    const matches: Array<{ site: Site; names: Set<string>; operations: Set<string> }> = [];
    const counts = new Map<string, number>();
    for (const site of sites) {
      if (documentationPath.test(site.path) || /^\s*(?:import\b|from\b|\/\/|\/\*|\*|#)/.test(site.text)) continue;
      counts.set(site.path, (counts.get(site.path) ?? 0) + 1);
      const code = codeOnly(site.text);
      const names = new Set(code.match(words));
      if (!names.size) continue;
      for (const name of names) {
        const paths = matchedPaths.get(name) ?? new Set<string>();
        paths.add(site.path);
        matchedPaths.set(name, paths);
      }
      matches.push({ site, names, operations: new Set(operationNames(code)) });
    }
    for (const { site, names, operations } of matches) {
      const paths = hunkRanges.get(site.path)?.some(({ start, end }) => site.line >= start && site.line < end) ? inside : outside;
      const bucket = paths.get(site.path) ?? [];
      // Ubiquitous names should not outrank a specific call to a changed operation.
      const score = Math.max(...[...names].map(name => (operations.has(name) ? 2 : 1) / (matchedPaths.get(name)!.size + 2)))
        * (testPath.test(site.path) ? 1.2 : 1);
      bucket.push({ ...site, score });
      paths.set(site.path, bucket);
    }
    let taken = 0;
    for (const group of [outside, inside]) {
      const buckets = [...group.values()]
        .map(bucket => bucket.sort((a, b) => b.score - a.score))
        .sort((a, b) => b[0].score - a[0].score);
      for (let n = 0; buckets.some(bucket => bucket[n]); n++) {
        for (const bucket of buckets) {
          const site = bucket[n];
          if (!site || covered.get(site.path)?.has(site.line)) continue;
          if (taken >= limit) {
            gaps.add(`Excerpt limit reached at ${site.path}:${site.line}; what do remaining uses of ${[...terms].join(", ")} observe?`);
            return;
          }
          taken++;
          const lines = changedSources.get(site.path) ?? sourceLines(await read(site.path));
          if (!lines || site.line > lines.length) {
            gaps.add(`${site.path}:${site.line}: source unavailable for ${site.text.match(words)?.[0]}; what does this use require?`);
            continue;
          }
          const start = Math.max(0, site.line - 7), end = Math.min(lines.length, site.line + 7);
          const seen = covered.get(site.path) ?? new Set<number>();
          const block = lines.slice(start, end).map((text, i) => {
            seen.add(start + i + 1);
            return `${start + i + 1}: ${text.length > 240 ? text.slice(0, 240) + " [line truncated]" : text}`;
          });
          covered.set(site.path, seen);
          blocks.push(`${site.path}:${site.line}\n${block.join("\n")}`);
          if (follow) {
            const owner = lines.slice(start, site.line).reverse().map(callable).find(Boolean);
            // Follow nearby argument producers as well as the enclosing caller.
            const adjacent = lines.slice(Math.max(start, site.line - 4), Math.min(end, site.line + 3));
            for (const name of [owner, ...operationNames(codeOnly(site.text)), ...adjacent.flatMap(s => operationNames(codeOnly(s)))]) {
              if (name && !terms.has(name) && next.size < 8) next.add(name);
            }
          }
        }
      }
    }
    const capped = [...counts].find(([, count]) => count >= 16);
    if (capped && repoRoot) gaps.add(`${capped[0]}: per-file match limit; which later uses of ${[...terms].join(", ")} remain unverified?`);
  };
  await search(names, true, MAX_SITES - 8);
  await search(next, false, 8);
  const limitations = [...gaps];
  return ["## Diff-linked behavioral evidence (bounded leads, not findings)",
    ...limitations.slice(0, 10), ...(limitations.length > 10 ? [`${limitations.length - 10} more trace limitations omitted.`] : []),
    ...blocks, ...(!blocks.length ? ["No numbered cross-reference excerpts selected; this does not establish absence of callers or tests."] : [])];
}
