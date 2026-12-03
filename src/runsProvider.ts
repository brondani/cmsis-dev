import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { CREATE_DEMO_ACTION_ID, CREATE_DEMO_ICON } from "./actionDefinitions";
import { getDemoVideoPath } from "./runRetentionCore";
import { resolveWorkflowRunsDirUri } from "./workflowConfig";
import { getOutputFollowUpStateForUri } from "./workflows/promptWorkflow";
export { getRelatedRunFilePaths } from "./runRetentionCore";

interface RunOutputMetadata {
  workflowId?: string;
  workflowTitle?: string;
  prContext?: {
    pr?: {
      number?: number;
    };
  };
  issueContext?: {
    owner?: string;
    repo?: string;
    issue?: {
      number?: number;
    };
  };
  workflowRunContext?: {
    run?: {
      htmlUrl?: string;
    };
  };
  commit?: {
    hash?: string;
    rootPath?: string;
  };
  localChangesContext?: {
    workspaceFolderName?: string;
    rootPath?: string;
  };
}

const runVisuals: Record<string, { icon: string; color: string }> = {
  "start-work": { icon: "git-branch", color: "charts.green" },
  "plan-next-steps": { icon: "list-ordered", color: "charts.green" },
  "review-changes": { icon: "inspect", color: "charts.green" },
  "commit-changes": { icon: "git-commit", color: "charts.green" },
  "create-pr": { icon: "code", color: "charts.green" },
  "explain-issue": { icon: "search", color: "charts.blue" },
  "explain-ci-failure": { icon: "search", color: "charts.blue" },
  "auto-rebase": { icon: "sync", color: "charts.orange" },
  "review-pr": { icon: "inspect", color: "charts.yellow" },
  "review-commit": { icon: "inspect", color: "charts.yellow" },
  [CREATE_DEMO_ACTION_ID]: { icon: CREATE_DEMO_ICON, color: "charts.purple" },
  "transcribe-audio": { icon: "mic", color: "charts.purple" }
};

export class RunOutputItem extends vscode.TreeItem {
  readonly modifiedAt: number;

  constructor(
    public readonly uri: vscode.Uri,
    modifiedAt: number,
    label: string,
    contextValue: string,
    metadata?: RunOutputMetadata
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.modifiedAt = modifiedAt;
    this.resourceUri = uri;
    this.description = new Date(modifiedAt).toLocaleString();
    this.tooltip = [
      ...(metadata?.workflowTitle ? [metadata.workflowTitle] : []),
      path.basename(uri.fsPath),
      `Updated: ${new Date(modifiedAt).toLocaleString()}`,
      uri.fsPath
    ].join("\n");
    if (typeof vscode.ThemeIcon === "function" && typeof vscode.ThemeColor === "function") {
      const visual = metadata?.workflowId ? runVisuals[metadata.workflowId] : undefined;
      this.iconPath = visual
        ? new vscode.ThemeIcon(visual.icon, new vscode.ThemeColor(visual.color))
        : new vscode.ThemeIcon("markdown", new vscode.ThemeColor("foreground"));
    }
    this.contextValue = contextValue;
    this.command = {
      command: "cmsisDev.openRunOutputPreview",
      title: "Open as Preview",
      arguments: [uri.fsPath]
    };
  }
}

class RunsPlaceholderItem extends vscode.TreeItem {
  constructor(label: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
  }
}

type RunsTreeItem = RunOutputItem | RunsPlaceholderItem;

export class RunsProvider implements vscode.TreeDataProvider<RunsTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<RunsTreeItem | undefined | null | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private outputs: RunOutputItem[] = [];

  async refresh(): Promise<void> {
    this.outputs = await this.loadOutputs();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getParent(): vscode.ProviderResult<RunsTreeItem> {
    return undefined;
  }

  async revealableOutputForUri(uri: vscode.Uri): Promise<RunOutputItem | undefined> {
    await this.refresh();
    const targetPath = normalizeFilePath(uri.fsPath);
    return this.outputs.find((output) => normalizeFilePath(output.uri.fsPath) === targetPath);
  }

  getTreeItem(element: RunsTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(): Promise<RunsTreeItem[]> {
    if (this.outputs.length === 0) {
      this.outputs = await this.loadOutputs();
    }

    return this.outputs.length > 0 ? this.outputs : [new RunsPlaceholderItem("No generated outputs yet")];
  }

  private async loadOutputs(): Promise<RunOutputItem[]> {
    const runsDirUri = await resolveWorkflowRunsDirUri();
    if (!runsDirUri || runsDirUri.scheme !== "file") {
      return [];
    }

    try {
      const entries = await fs.readdir(runsDirUri.fsPath, { withFileTypes: true });
      const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
      const outputs = await Promise.all(
        [...files]
          .filter((name) => name.endsWith(".md") && !name.endsWith(".reasoning.md"))
          .map(async (name) => {
            const outputUri = vscode.Uri.file(path.join(runsDirUri.fsPath, name));
            const stat = await fs.stat(outputUri.fsPath);
            const metadata = await readRunOutputMetadata(outputUri);
            const followUpState = await getOutputFollowUpStateForUri(outputUri);
            const hasDemoVideo = metadata?.workflowId === CREATE_DEMO_ACTION_ID && files.has(getDemoVideoPath(name));
            return new RunOutputItem(
              outputUri,
              stat.mtimeMs,
              getDisplayLabel(outputUri.fsPath, metadata),
              toRunOutputContextValue(followUpState, metadata, hasDemoVideo),
              metadata
            );
          })
      );

      outputs.sort((left, right) => {
        const modifiedDelta = right.modifiedAt - left.modifiedAt;
        return modifiedDelta !== 0
          ? modifiedDelta
          : path.basename(left.uri.fsPath).localeCompare(path.basename(right.uri.fsPath));
      });
      return outputs;
    } catch {
      return [];
    }
  }
}

function normalizeFilePath(fsPath: string): string {
  const normalized = path.normalize(fsPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function readRunOutputMetadata(outputUri: vscode.Uri): Promise<RunOutputMetadata | undefined> {
  try {
    const raw = await fs.readFile(`${outputUri.fsPath}.meta.json`, "utf8");
    return JSON.parse(raw) as RunOutputMetadata;
  } catch {
    return undefined;
  }
}

function getDisplayLabel(fsPath: string, metadata?: RunOutputMetadata): string {
  return path.basename(fsPath);
}

function toRunOutputContextValue(followUpState: {
  canOpenReasoning?: boolean;
  canOpenPr?: boolean;
  canOpenIssue?: boolean;
  canOpenWorkflowRun?: boolean;
  canPostComment?: boolean;
  canSubmitPr?: boolean;
  canCommitChanges?: boolean;
  canFixInChat?: boolean;
  canPlanNextSteps?: boolean;
  canExecuteInChat?: boolean;
  canStartWork?: boolean;
  canCreatePr?: boolean;
  canReviewCommit?: boolean;
  canRenderDemoVideo?: boolean;
  canOpenDemoStoryboard?: boolean;
}, metadata: RunOutputMetadata | undefined, hasDemoVideo: boolean): string {
  const tokens = ["cmsisDev.runOutput"];
  if (hasDemoVideo) {
    tokens.push("canOpenDemoVideo");
  }
  if (followUpState.canOpenDemoStoryboard) {
    tokens.push("canOpenDemoStoryboard");
  }
  if (followUpState.canRenderDemoVideo) {
    tokens.push("canRenderDemoVideo");
  }
  if (followUpState.canOpenReasoning) {
    tokens.push("canOpenReasoning");
  }
  if (followUpState.canOpenPr) {
    tokens.push("canOpenPr");
  }
  if (followUpState.canOpenIssue) {
    tokens.push("canOpenIssue");
  }
  if (followUpState.canOpenWorkflowRun) {
    tokens.push("canOpenWorkflowRun");
  }
  if (followUpState.canPostComment) {
    tokens.push("canPostComment");
  }
  if (followUpState.canSubmitPr) {
    tokens.push("canSubmitPr");
  }
  if (followUpState.canCommitChanges) {
    tokens.push("canCommitChanges");
  }
  if (
    followUpState.canStartWork ||
    (metadata?.workflowId === "explain-issue" &&
      Boolean(metadata?.issueContext?.owner && metadata?.issueContext?.repo && metadata?.issueContext?.issue?.number))
  ) {
    tokens.push("canStartWork");
  }
  if (followUpState.canCreatePr || (metadata?.workflowId === "commit-changes" && Boolean(metadata?.commit?.rootPath))) {
    tokens.push("canCreatePr");
  }
  if (
    followUpState.canReviewCommit ||
    (metadata?.workflowId === "commit-changes" && Boolean(metadata?.commit?.rootPath && metadata?.commit?.hash))
  ) {
    tokens.push("canReviewCommit");
  }
  if (
    followUpState.canPlanNextSteps ||
    metadata?.workflowId === "review-pr" ||
    metadata?.workflowId === "review-changes" ||
    metadata?.workflowId === "review-commit" ||
    metadata?.workflowId === "explain-issue" ||
    metadata?.workflowId === "start-work" ||
    metadata?.workflowId === "explain-ci-failure"
  ) {
    tokens.push("canPlanNextSteps");
  }
  if (followUpState.canExecuteInChat || metadata?.workflowId === "plan-next-steps") {
    tokens.push("canExecute");
  }
  return tokens.join(".");
}
