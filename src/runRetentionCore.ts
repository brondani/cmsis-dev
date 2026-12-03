import * as fs from "node:fs/promises";
import * as path from "node:path";

export function getDemoVideoPath(outputPath: string): string {
  return `${outputPath}.demo.webm`;
}

export function getDemoVsixPath(outputPath: string): string {
  return `${outputPath}.demo.vsix`;
}

export function getDemoDiagnosticsPaths(outputPath: string): { report: string; screenshot: string } {
  return { report: `${outputPath}.demo.failure.json`, screenshot: `${outputPath}.demo.failure.png` };
}

export function getRelatedRunFilePaths(outputPath: string): string[] {
  const files = [outputPath, `${outputPath}.reasoning.md`, `${outputPath}.meta.json`];
  if (path.basename(outputPath).startsWith("create-demo-")) {
    const { report, screenshot } = getDemoDiagnosticsPaths(outputPath);
    files.push(`${outputPath}.demo.json`, getDemoVideoPath(outputPath), getDemoVsixPath(outputPath), report, screenshot);
  }
  return files;
}

export async function pruneRunFiles(runsDirPath: string, limit: number, pendingOutputs: ReadonlySet<string> = new Set()): Promise<void> {
  const entries = await fs.readdir(runsDirPath, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  const outputs = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !entry.name.endsWith(".reasoning.md") && !pendingOutputs.has(path.join(runsDirPath, entry.name)))
    .map(async (entry) => {
      const outputPath = path.join(runsDirPath, entry.name);
      try {
        return { outputPath, modifiedAt: (await fs.stat(outputPath)).mtimeMs };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      }
    }));
  const candidates = outputs.filter((output) => output !== undefined);
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt || path.basename(left.outputPath).localeCompare(path.basename(right.outputPath)));
  for (const output of candidates.slice(limit)) {
    if (pendingOutputs.has(output.outputPath)) continue;
    await Promise.all(getRelatedRunFilePaths(output.outputPath).map((filePath) => fs.rm(filePath, { force: true })));
  }
}
