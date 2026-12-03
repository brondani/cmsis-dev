import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

export interface MediaTools {
  ffmpeg: string;
  ffprobe: string;
}

const PACKAGES = ["@ffmpeg-installer/ffmpeg@1.1.0", "@ffprobe-installer/ffprobe@2.1.2"];

function throwIfCancelled(token?: vscode.CancellationToken): void {
  if (token?.isCancellationRequested) {
    throw new vscode.CancellationError();
  }
}

function execute(command: string, args: string[], cwd?: string, token?: vscode.CancellationToken): Promise<boolean> {
  throwIfCancelled(token);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      shell: cwd !== undefined && process.platform === "win32",
      stdio: "ignore"
    });
    let cancellation: vscode.Disposable | undefined;
    let settled = false;
    const finish = (error?: Error, success = false) => {
      if (settled) {
        return;
      }
      settled = true;
      cancellation?.dispose();
      if (error) {
        reject(error);
      } else {
        resolve(success);
      }
    };
    const cancel = () => {
      if (settled) {
        return;
      }
      if (cwd !== undefined && process.platform === "win32" && child.pid) {
        // npm.cmd runs under a shell; stop that invocation's descendants as well.
        const terminate = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        terminate.once("error", () => { child.kill(); finish(new vscode.CancellationError()); });
        terminate.once("close", () => finish(new vscode.CancellationError()));
      } else {
        child.kill();
        finish(new vscode.CancellationError());
      }
    };
    child.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? undefined : error));
    child.once("close", (code) => finish(token?.isCancellationRequested ? new vscode.CancellationError() : undefined, code === 0));
    cancellation = token?.onCancellationRequested(cancel);
    if (token?.isCancellationRequested) {
      cancel();
    }
  });
}

async function availableCommand(command: string, token?: vscode.CancellationToken): Promise<string | undefined> {
  return (await execute(command, ["-version"], undefined, token)) ? command : undefined;
}

async function installedCommand(storagePath: string, packageName: string, token?: vscode.CancellationToken): Promise<string | undefined> {
  throwIfCancelled(token);
  try {
    const installer = require(path.join(storagePath, "node_modules", packageName)) as { path: string };
    await fs.access(installer.path);
    return (await execute(installer.path, ["-version"], undefined, token)) ? installer.path : undefined;
  } catch {
    throwIfCancelled(token);
    return undefined;
  }
}

export async function resolveAvailableMediaTools(storagePath: string, token?: vscode.CancellationToken): Promise<Partial<MediaTools>> {
  const ffmpeg = await availableCommand("ffmpeg", token) ?? await installedCommand(storagePath, "@ffmpeg-installer/ffmpeg", token);
  const ffprobe = await availableCommand("ffprobe", token) ?? await installedCommand(storagePath, "@ffprobe-installer/ffprobe", token);
  throwIfCancelled(token);
  return { ffmpeg, ffprobe };
}

export async function ensureMediaTools(storagePath: string, token?: vscode.CancellationToken): Promise<MediaTools | undefined> {
  const available = await resolveAvailableMediaTools(storagePath, token);
  throwIfCancelled(token);
  if (available.ffmpeg && available.ffprobe) {
    return { ffmpeg: available.ffmpeg, ffprobe: available.ffprobe };
  }

  const missing = [!available.ffmpeg && "FFmpeg", !available.ffprobe && "FFprobe"].filter(Boolean).join(" and ");
  const choice = await vscode.window.showWarningMessage(
    `${missing} ${missing.includes(" and ") ? "are" : "is"} required for transcription. Download portable FFmpeg and FFprobe binaries into CMSIS-Dev extension storage? This uses npm and does not modify your system PATH.`,
    { modal: true },
    "Install"
  );
  throwIfCancelled(token);
  if (choice !== "Install") {
    return undefined;
  }

  await fs.mkdir(storagePath, { recursive: true });
  const installed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: "Installing FFmpeg and FFprobe for transcription"
  }, () => execute(process.platform === "win32" ? "npm.cmd" : "npm", [
    "install", "--ignore-scripts", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", "--prefix", ".", ...PACKAGES
  ], storagePath, token));
  throwIfCancelled(token);
  if (!installed) {
    throw new Error("Could not install FFmpeg and FFprobe. Install npm or FFmpeg and FFprobe manually, then make both available on PATH.");
  }

  const resolved = await resolveAvailableMediaTools(storagePath, token);
  if (!resolved.ffmpeg || !resolved.ffprobe) {
    throw new Error("FFmpeg and FFprobe installation completed but the binaries could not be run. Install them manually and add both to PATH.");
  }
  return { ffmpeg: resolved.ffmpeg, ffprobe: resolved.ffprobe };
}