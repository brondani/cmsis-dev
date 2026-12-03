import * as vscode from "vscode";
import { WorkflowDefinition } from "./types";
import { loadWorkflowDefinitions } from "./workflowConfig";
import { commitActionDefinition } from "./commitActionDefinition";
import { completeInteractiveAction, CREATE_DEMO_ACTION_ID, CREATE_DEMO_ICON, interactiveActionCatalog, interactiveActions, matchesInteractiveActionContract } from "./actionDefinitions";

const groups = [
  { id: "development", label: "Development", description: "Start → review → commit → PR", icon: "code", color: "charts.green", actions: ["start-work", "review-changes", "commit-changes", "create-pr"] },
  { id: "investigation", label: "Investigation", description: "Understand issues and CI failures", icon: "search", color: "charts.blue", actions: ["explain-issue", "explain-ci-failure"] },
  { id: "operations", label: "Operations", description: "Update the active branch", icon: "sync", color: "charts.orange", actions: ["auto-rebase"] },
  { id: "collaboration", label: "Collaboration", description: "Review PRs and commits", icon: "comment-discussion", color: "charts.yellow", actions: ["review-pr", "review-commit"] },
  { id: "utilities", label: "Utilities", description: "Transcribe recordings and create demos", icon: "tools", color: "charts.purple", actions: ["transcribe-audio", "create-demo"] },
  { id: "custom", label: "Custom Actions", description: "Workspace workflows", icon: "extensions", color: "foreground", actions: [] as string[] }
];

class ActionGroupItem extends vscode.TreeItem {
  constructor(public readonly group: typeof groups[number], public readonly children: ActionItem[]) {
    super(group.label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `cmsisDev.actions.${group.id}`;
    this.description = group.description;
    this.tooltip = `${group.label}: ${group.description}`;
    this.contextValue = "cmsisDev.actionGroup";
    this.iconPath = new vscode.ThemeIcon(group.icon, new vscode.ThemeColor(group.color));
  }
}

type ActionTreeItem = ActionGroupItem | ActionItem;

export function getActionThemeIcon(workflowId: string): vscode.ThemeIcon {
  const group = groups.find((candidate) => candidate.actions.includes(workflowId)) ?? groups[groups.length - 1];
  const icon = workflowId === CREATE_DEMO_ACTION_ID ? CREATE_DEMO_ICON
    : workflowId.startsWith("review-") ? "inspect" : workflowId === "commit-changes" ? "git-commit" : workflowId === "start-work" ? "git-branch" : workflowId === "auto-rebase" ? "sync" : workflowId === "plan-next-steps" ? "list-ordered" : workflowId === "transcribe-audio" ? "mic" : group.icon;
  return new vscode.ThemeIcon(icon, new vscode.ThemeColor(group.color));
}

export class ActionItem extends vscode.TreeItem {
  constructor(public readonly workflow: WorkflowDefinition) {
    super(workflow.title, vscode.TreeItemCollapsibleState.None);
    this.id = `cmsisDev.action.${workflow.id}`;
    this.description = workflow.description;
    this.tooltip = `${workflow.title}\n${workflow.description}`;
    this.iconPath = getActionThemeIcon(workflow.id);
    this.contextValue = "cmsisDev.action";
    this.command = {
      command: "cmsisDev.runActionInChat",
      title: "Run AI Action",
      arguments: [workflow]
    };
  }
}

export class ActionsProvider implements vscode.TreeDataProvider<ActionTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<ActionTreeItem | undefined | null | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private workflows: WorkflowDefinition[] = [];

  async refresh(): Promise<void> {
    this.workflows = await loadWorkflowDefinitions();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getTreeItem(element: ActionTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ActionTreeItem): Promise<ActionTreeItem[]> {
    if (element) return element instanceof ActionGroupItem ? element.children : [];
    if (this.workflows.length === 0) this.workflows = await loadWorkflowDefinitions();
    const items = new Map(this.getWorkflows().map((workflow) => [workflow.id, new ActionItem(workflow)]));
    const known = new Set(groups.flatMap((group) => group.actions));
    return groups.flatMap((group) => {
      const children: ActionItem[] = group.id === "custom"
        ? [...items].filter(([id]) => !known.has(id)).map(([, item]) => item)
        : group.actions.flatMap((id) => items.has(id) ? [items.get(id)!] : []);
      return children.length ? [new ActionGroupItem(group, children)] : [];
    });
  }

  getWorkflows(): WorkflowDefinition[] {
    const workflows = interactiveActionCatalog(this.workflows);
    for (const [id, builtin] of interactiveActions) {
      const configured = workflows.get(id)!;
      workflows.set(id, matchesInteractiveActionContract(configured, builtin) ? completeInteractiveAction(configured) : builtin);
    }
    workflows.delete("plan-next-steps");
    workflows.set(commitActionDefinition.id, commitActionDefinition);
    const ordered = groups.flatMap((group) => group.actions).flatMap((id) => workflows.has(id) ? [workflows.get(id)!] : []);
    return [...ordered, ...[...workflows.values()].filter((workflow) => !ordered.includes(workflow))];
  }
}
