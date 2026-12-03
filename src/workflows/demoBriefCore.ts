import { lookup } from "node:dns";
import * as fs from "node:fs/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isSensitiveRepositoryPath } from "../reviewPaths";

export const demoExcerptLength = 8000;
export const nonTextControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export async function readDemoText(filePath: string, limit = demoExcerptLength) {
  const name = path.basename(filePath);
  if (!(await fs.stat(filePath)).isFile()) throw new Error(`Choose a regular text file for ${name}.`);
  const file = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer);
    const truncated = bytesRead > limit;
    const encoding = buffer[0] === 255 && buffer[1] === 254 ? "utf-16le"
      : buffer[0] === 254 && buffer[1] === 255 ? "utf-16be" : "utf-8";
    const text = new TextDecoder(encoding, { fatal: true }).decode(
      buffer.subarray(0, Math.min(bytesRead, limit)), { stream: truncated }
    );
    if (nonTextControl.test(text) || !text.trim()) throw new Error("Empty or binary file");
    return { name, text, truncated };
  } catch {
    throw new Error(`Could not read text from ${name}. Use UTF-8 or UTF-16 text.`);
  } finally {
    await file.close();
  }
}

export function demoBriefReferences(text: string) {
  const links = new Set<string>();
  const files = new Set<string>();
  const issues = new Set<string>();
  const addTarget = (value: string) => {
    if (/^https:\/\//i.test(value)) links.add(value);
    else if (!/^[\w+.-]+:\/\//.test(value) || /^file:\/\//i.test(value)) files.add(value);
  };
  // Markdown links and reference definitions preserve file names containing spaces.
  const prose = text.replace(/\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+"[^"\r\n]*")?\s*\)|^\s*\[[^\]\r\n]+\]:\s*(?:<([^>\r\n]+)>|(\S+))/gm,
    (_match, linkAngle, link, refAngle, ref) => {
      addTarget(linkAngle ?? link ?? refAngle ?? ref);
      return " ";
    });
  const withoutUrls = prose.replace(/(?:https|file):\/\/[^\s<>"\x60]+/gi, (url) => {
    addTarget(url.replace(/[)\],.!?]+$/, ""));
    return " ";
  });
  for (const match of withoutUrls.matchAll(/(?:^|[\s([{\x60])((?:[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+)?#[1-9]\d*)\b/g)) {
    issues.add(match[1]);
  }
  const withoutCode = withoutUrls.replace(/\x60([^\x60\r\n]+)\x60/g, (_match, literal: string) => {
    if (/\.[A-Za-z0-9_-]{1,14}$/.test(literal) || /^\.{1,2}[\\/]/.test(literal)) addTarget(literal);
    return " ";
  });
  for (const match of withoutCode.matchAll(/(?:^|[\s([{])((?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|[\w.-]+[\\/])?[\w./\\-]+\.[A-Za-z][A-Za-z0-9_-]{0,13})(?=$|[\s.),;:\]])/gm)) {
    addTarget(match[1]);
  }
  return { links: [...links], files: [...files], issues: [...issues] };
}

export async function resolveDemoReferenceFile(reference: string, briefDirectory: string, repository: string) {
  const url = /^file:\/\//i.test(reference) ? new URL(reference) : undefined;
  if (url?.hostname) return;
  const value = url ? fileURLToPath(url) : decodeURIComponent(reference.split("#", 1)[0]);
  const roots = [...new Set([briefDirectory, repository])];
  const allowed = (candidate: string) => roots.some((root) => {
    const relative = path.relative(root, candidate);
    return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      && !relative.split(path.sep).some((part) => [".git", ".ssh", ".gnupg", ".aws"].includes(part.toLowerCase()))
      && !isSensitiveRepositoryPath(relative);
  });
  for (const directory of roots) {
    const unresolved = path.resolve(directory, value);
    if (!allowed(unresolved)) continue;
    const candidate = await fs.realpath(unresolved).catch(() => undefined);
    if (candidate && allowed(candidate)) return candidate;
  }
}

const nonPublicIPv4 = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
] as const) nonPublicIPv4.addSubnet(address, bits);

export function isPublicDemoAddress(address: string, family: number) {
  if (family === 4) return !nonPublicIPv4.check(address);
  return family === 6 && /^[23][\da-f]{3}:/i.test(address)
    && !/^(?:2001:(?:0*:|db8:)|2002:|3fff:)/i.test(address);
}

function publicReferenceUrl(value: string) {
  const url = new URL(value);
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(literal);
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || (family && !isPublicDemoAddress(literal, family))) throw new Error("Use a public HTTPS reference without credentials.");
  return url;
}

export async function readDemoWebReference(value: string, signal?: AbortSignal, redirects = 3): Promise<string> {
  const url = publicReferenceUrl(value);
  return new Promise((resolve, reject) => {
    get(url, {
      agent: false, signal, headers: { "User-Agent": "CMSIS-Dev", Accept: "text/html,text/plain,text/markdown,application/json" },
      // Resolve and validate the addresses that this connection will actually use.
      lookup(hostname, options, callback) {
        lookup(hostname, { all: true }, (error, records) => {
          if (error) return callback(error, "", 0);
          const publicRecords = records.filter(({ address, family }) => isPublicDemoAddress(address, family));
          if (!publicRecords.length || records.length !== publicRecords.length) {
            return callback(new Error("Reference resolves to a private or reserved address."), "", 0);
          }
          const { address, family } = publicRecords[0];
          return options.all ? callback(null, publicRecords) : callback(null, address, family);
        });
      }
    }, async (response) => {
      try {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        const type = response.headers["content-type"] ?? "";
        if (redirects && [301, 302, 303, 307, 308].includes(status) && location) {
          response.destroy();
          resolve(await readDemoWebReference(new URL(location, url).href, signal, redirects - 1));
          return;
        }
        if (status !== 200 || !/^(?:text\/|application\/(?:json|xml|xhtml\+xml))/i.test(type)) {
          response.destroy();
          throw new Error("The reference did not return a readable text page.");
        }
        let body = "";
        response.setEncoding("utf8");
        for await (const chunk of response) {
          body += chunk;
          if (body.length >= 192_000) break;
        }
        if (/html/i.test(type)) {
          body = body.replace(/<!--[\s\S]*?-->|<(script|style|svg|nav|header|footer|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
            .replace(/<[^>]+>/g, " ").replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => ({
              "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'"
            }[entity] ?? entity)).replace(/\s+/g, " ");
        }
        if (!body.trim() || nonTextControl.test(body)) throw new Error("The reference contained no readable text.");
        resolve(body.trim().slice(0, demoExcerptLength));
      } catch (error) {
        reject(error);
      }
    }).on("error", reject);
  });
}
