import * as os from "node:os";
import * as path from "node:path";
import type * as vscode from "vscode";

// Product-specific fixtures belong to the recording environment, not the editorial brief.
export function demoRenderInputs(extension: string | undefined, config: vscode.WorkspaceConfiguration) {
  if (!extension?.toLowerCase().startsWith("arm.cmsis-csolution@")) return undefined;
  const variables = config.get<Record<string, string>>("cmsis-csolution.environmentVariables");
  const root = variables?.CMSIS_PACK_ROOT || process.env.CMSIS_PACK_ROOT || (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Arm", "Packs")
    : path.join(os.homedir(), ".cache", "arm", "packs"));
  return {
    args: ["--pack-root", root],
    confirmation: `Copy matching installed board and device packs from ${root} into the offline session.`,
    missingInputHint(report: { hardwarePacks?: unknown }) {
      return Array.isArray(report.hardwarePacks) && !report.hardwarePacks.length
        ? `No installed board or device pack matched the storyboard in ${root}. Check the pack root and hardware name if this click needs the hardware catalog.`
        : undefined;
    }
  };
}
