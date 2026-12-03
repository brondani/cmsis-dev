import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { ActionsProvider, getActionThemeIcon } from "./actionsProvider";
import { requestActionInChat } from "./actionChat";
import { ActionsMcp } from "./actionsMcp";
import { ACTIONS_TOOL_NAME, ActionsTool } from "./actionsTool";
import { ChatDiagnosticsProvider } from "./chatDiagnosticsProvider";
import { clearOpenChatDiagnosticsTraces, openChatDiagnosticsTrace } from "./chatDiagnosticsTracePanel";
import { createActionWorkflow } from "./createWorkflow";
import {
  manageCmsisDevLanguageModelProvider,
  refreshCmsisDevLanguageModelProvider,
  registerCmsisDevLanguageModelProvider
} from "./languageModelProvider";
import { getRelatedRunFilePaths, RunOutputItem, RunsProvider } from "./runsProvider";
import { continueRebaseInChat } from "./runOutputChat";
import { isRunWritePending, pruneSavedRuns } from "./runRetention";
import { clearGitHubToken, getGitHubToken, initializeSecretStorage, setGitHubToken } from "./secrets";
import { WorkflowDefinition } from "./types";
import { createWorkflowDiagnosticCollection, refreshWorkflowDiagnostics, validateWorkflowTextDocument } from "./workflowDiagnostics";
import { WorkflowsProvider } from "./workflowsProvider";
import {
  getConfiguredWorkflowConfigPath,
  initializeWorkflowConfig,
  loadWorkflowDefinitions,
  resolveWorkspaceWorkflowConfigUri,
  resolveWorkflowRunsDirUri
} from "./workflowConfig";
import {
  commitChangesForActiveOutput,
  commitChangesForOutputUri,
  createPrForActiveOutput,
  createPrForOutputUri,
  executeSavedRun,
  fixInChatForActiveOutput,
  fixInChatForOutputUri,
  getActiveOutputFollowUpState,
  getOutputFollowUpStateForUri,
  openIssueForActiveOutput,
  openIssueForOutputUri,
  openPrForActiveOutput,
  openPrForOutputUri,
  openReasoningForActiveOutput,
  openReasoningForOutputUri,
  openWorkflowRunForActiveOutput,
  openWorkflowRunForOutputUri,
  postCommentForActiveOutput,
  postCommentForOutputUri,
  reviewCommitForActiveOutput,
  reviewCommitForOutputUri,
  startWorkForActiveOutput,
  startWorkForOutputUri,
  submitPrForActiveOutput,
  submitPrForOutputUri
} from "./workflows/promptWorkflow";
import {
  CMSIS_DEV_REASONING_EFFORTS,
  formatReasoningEffortLabel,
  getConfiguredReasoningEffort,
  updateConfiguredReasoningEffort
} from "./reasoningEffort";
import { ChatConversationDiagnostic, ChatRequestDiagnostic, resolveChatRequestDiagnostic } from "./requestDiagnostics";

function chatDiagnosticUri(diagnostic: ChatRequestDiagnostic): vscode.Uri {
  return vscode.Uri.from({
    scheme: "cmsis-dev-chat-diagnostic",
    path: `/${diagnostic.conversationId}/${diagnostic.id}.json`,
    query: `startedAt=${encodeURIComponent(String(diagnostic.metadata.startedAt ?? diagnostic.metadata.timestamp ?? ""))}`
  });
}

async function showChatDiagnosticDocument(document: vscode.TextDocument): Promise<void> {
  const group = vscode.window.tabGroups.all.find((candidate) => candidate.tabs.some((tab) =>
    tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === document.uri.toString()
  ));
  await vscode.window.showTextDocument(document, { preview: false, viewColumn: group?.viewColumn });
}

function resolveChatConversationDiagnostic(value: unknown): ChatConversationDiagnostic | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  const conversation = candidate.conversation ?? candidate;
  if (!conversation || typeof conversation !== "object") {
    return undefined;
  }
  const record = conversation as Record<string, unknown>;
  return typeof record.label === "string" && Array.isArray(record.requests)
    ? conversation as ChatConversationDiagnostic
    : undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  try {
    await initializeSecretStorage(context.secrets);
  } catch {
    vscode.window.showWarningMessage("CMSIS-Dev could not initialize saved credentials. Check VS Code secret storage or configure integrations manually.");
  }
  const languageModelProvider = registerCmsisDevLanguageModelProvider(context);
  await languageModelProvider.initializeChatDiagnostics();
  const provider = new ActionsProvider();
  const actionsTreeView = vscode.window.createTreeView("cmsisDev.actions", {
    treeDataProvider: provider
  });
  const runsProvider = new RunsProvider();
  const runsTreeView = vscode.window.createTreeView("cmsisDev.runs", {
    treeDataProvider: runsProvider,
    canSelectMany: true
  });
  const chatDiagnosticsProvider = new ChatDiagnosticsProvider(languageModelProvider.chatDiagnostics);
  const chatDiagnosticsTreeView = vscode.window.createTreeView("cmsisDev.chatDiagnostics", {
    treeDataProvider: chatDiagnosticsProvider
  });
  const chatDiagnosticContents = new Map<string, string>();
  const chatDiagnosticChanged = new vscode.EventEmitter<vscode.Uri>();
  const chatDiagnosticContentProvider = vscode.workspace.registerTextDocumentContentProvider("cmsis-dev-chat-diagnostic", {
    onDidChange: chatDiagnosticChanged.event,
    provideTextDocumentContent: (uri) => chatDiagnosticContents.get(uri.toString()) ?? ""
  });
  const workflowsProvider = new WorkflowsProvider();
  const workflowDiagnostics = createWorkflowDiagnosticCollection();
  async function refreshCatalog(): Promise<void> {
    await Promise.all([
      provider.refresh(), runsProvider.refresh(), workflowsProvider.refresh(),
      refreshWorkflowDiagnostics(workflowDiagnostics)
    ]);
  }

  // A different workflow location can also change the sibling Runs directory.
  // Discard stale asynchronous resolutions if settings change during a refresh.
  let generation = 0;
  let watchers: vscode.Disposable | undefined;
  async function watchCatalog(): Promise<void> {
    const current = ++generation;
    const runsDir = await resolveWorkflowRunsDirUri();
    if (generation !== current) return;
    watchers?.dispose();
    const file = createWorkflowWatcher(getConfiguredWorkflowConfigPath());
    file.onDidCreate(watchCatalog);
    file.onDidChange(refreshCatalog);
    file.onDidDelete(watchCatalog);
    const files = [file];
    if (runsDir?.scheme === "file") {
      const runs = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.dirname(runsDir.fsPath), "runs/*.{md,demo.webm,meta.json}")
      );
      const refresh = () => runsProvider.refresh();
      runs.onDidCreate(refresh);
      runs.onDidChange(refresh);
      runs.onDidDelete(refresh);
      files.push(runs);
    }
    watchers = vscode.Disposable.from(...files);
    await refreshCatalog();
  }

  const actionsTool = new ActionsTool(context.globalStorageUri.fsPath);
  const actionsMcp = new ActionsMcp(context, actionsTool);
  const reportActionsMcpError = (error: unknown) => {
    void vscode.window.showWarningMessage(`CMSIS-Dev Codex connection: ${error instanceof Error ? error.message : String(error)}`);
  };
  void actionsMcp.restore().catch(reportActionsMcpError);
  context.subscriptions.push(
    chatDiagnosticChanged,
    chatDiagnosticContentProvider,
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === "cmsis-dev-chat-diagnostic") {
        chatDiagnosticContents.delete(document.uri.toString());
      }
    }),
    workflowDiagnostics,
    { dispose() { ++generation; watchers?.dispose(); } },
    vscode.workspace.onDidChangeWorkspaceFolders(watchCatalog),
    vscode.workspace.onDidOpenTextDocument((document) => {
      void validateWorkflowTextDocument(document, workflowDiagnostics);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      void validateWorkflowTextDocument(event.document, workflowDiagnostics);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      void updateActiveOutputContexts(editor, runsProvider, runsTreeView);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("cmsisDev.workflowConfigPath")) {
        void watchCatalog();
      }
      if (event.affectsConfiguration("cmsisDev.maxRetainedRuns")) {
        void pruneSavedRuns().then(() => runsProvider.refresh());
      }
    }),
    actionsTreeView,
    chatDiagnosticsProvider,
    vscode.window.registerTreeDataProvider("cmsisDev.workflows", workflowsProvider),
    runsTreeView,
    chatDiagnosticsTreeView,
    actionsTool,
    vscode.lm.registerTool(ACTIONS_TOOL_NAME, actionsTool),
    actionsMcp,
    vscode.workspace.onDidGrantWorkspaceTrust(() => { void actionsMcp.restore().catch(reportActionsMcpError); }),
    vscode.commands.registerCommand("cmsisDev.configureCodexActions", () => actionsMcp.configure().catch(reportActionsMcpError)),
    vscode.commands.registerCommand("cmsisDev.initializeWorkflows", async () => {
      await initializeWorkflowConfig();
      await provider.refresh();
      await workflowsProvider.refresh();
      await runsProvider.refresh();
    }),
    vscode.commands.registerCommand("cmsisDev.createActionWorkflow", async () => {
      try {
        const created = await createActionWorkflow();
        if (!created) return;
        await Promise.all([provider.refresh(), workflowsProvider.refresh(), refreshWorkflowDiagnostics(workflowDiagnostics)]);
        await vscode.window.showTextDocument(created.uri, { preview: false });
        void vscode.window.showInformationMessage(`“${created.title}” is available under Custom Actions.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Create Action Workflow: ${message}`);
      }
    }),
    vscode.commands.registerCommand("cmsisDev.runActionInChat", async (workflow?: WorkflowDefinition) => {
      const chosen = workflow ?? (await chooseWorkflow(provider));
      if (!chosen) {
        return;
      }
      await requestActionInChat(chosen.id);
    }),
    vscode.commands.registerCommand("cmsisDev.transcribeAudio", async () => {
      await requestActionInChat("transcribe-audio");
    }),
    vscode.commands.registerCommand("cmsisDev.createDemo", async () => {
      await requestActionInChat("create-demo");
    }),
    vscode.commands.registerCommand("cmsisDev.commitChanges", async () => {
      await requestActionInChat("commit-changes");
    }),
    vscode.commands.registerCommand("cmsisDev.reviewChangesInChat", async (sourceControl?: vscode.SourceControl) => {
      const workflow = await resolveWorkflowById("review-changes");
      if (!workflow) {
        vscode.window.showWarningMessage("The 'Review Changes' workflow is not available.");
        return;
      }
      await requestActionInChat(workflow.id, { repositoryRootPath: getSourceControlRoot(sourceControl) });
    }),
    vscode.commands.registerCommand("cmsisDev.reviewCommit", async (sourceControl?: vscode.SourceControl) => {
      const workflow = await resolveWorkflowById("review-commit");
      if (!workflow) {
        vscode.window.showWarningMessage("The 'Review Commit' workflow is not available.");
        return;
      }
      await requestActionInChat(workflow.id, { repositoryRootPath: getSourceControlRoot(sourceControl) });
    }),
    vscode.commands.registerCommand("cmsisDev.startWork", async (sourceControl?: vscode.SourceControl) => {
      const rootPath = getSourceControlRoot(sourceControl);
      await requestActionInChat("start-work", rootPath ? { inputs: { rootPath } } : undefined);
    }),
    vscode.commands.registerCommand("cmsisDev.autoRebase", async (sourceControl?: vscode.SourceControl) => {
      const rootPath = getSourceControlRoot(sourceControl);
      await requestActionInChat("auto-rebase", rootPath ? { inputs: { rootPath } } : undefined);
    }),
    vscode.commands.registerCommand("cmsisDev.continueRebaseInChat", async (receipt: vscode.Uri | undefined, root: string, fallback: string) => {
      try {
        await continueRebaseInChat(receipt, root, fallback);
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not continue Auto Rebase in Chat: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
    vscode.commands.registerCommand("cmsisDev.planNextStepsForRunOutput", async (item?: unknown) => {
      const workflow = await resolveWorkflowById("plan-next-steps");
      if (!workflow) {
        vscode.window.showWarningMessage("The 'Plan Next Steps' workflow is not available.");
        return;
      }
      const targetUri = resolveRunOutputUri(item ?? vscode.window.activeTextEditor?.document.uri);
      if (!targetUri || !(await getOutputFollowUpStateForUri(targetUri)).canPlanNextSteps) {
        vscode.window.showWarningMessage("Select a saved review, issue explanation, or CI analysis to plan next steps.");
        return;
      }
      await requestActionInChat(workflow.id, { presetRunOutputUri: targetUri });
    }),
    ...["executeRunOutput", "executeRunOutputInChat", "attachRunOutputToChat"].map((id) =>
      vscode.commands.registerCommand(`cmsisDev.${id}`, (item?: unknown) =>
        executeSavedRun(resolveRunOutputUri(item ?? vscode.window.activeTextEditor?.document.uri))
      )
    ),
    vscode.commands.registerCommand("cmsisDev.refreshRuns", async () => {
      await runsProvider.refresh();
    }),
    vscode.commands.registerCommand("cmsisDev.refreshChatDiagnostics", () => {
      chatDiagnosticsProvider.refresh();
    }),
    vscode.commands.registerCommand("cmsisDev.clearChatDiagnostics", async () => {
      try {
        clearOpenChatDiagnosticsTraces();
        await languageModelProvider.clearChatDiagnostics();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`Failed to clear chat diagnostics: ${message}`);
      }
    }),
    vscode.commands.registerCommand("cmsisDev.openChatDiagnosticsTrace", (value: unknown) => {
      const conversation = resolveChatConversationDiagnostic(value);
      if (!conversation) {
        vscode.window.showWarningMessage("Could not resolve the selected chat session trace.");
        return;
      }
      openChatDiagnosticsTrace(conversation);
    }),
    vscode.commands.registerCommand("cmsisDev.openChatDiagnostic", async (diagnostic: unknown) => {
      const details = resolveChatRequestDiagnostic(diagnostic);
      if (!details) {
        vscode.window.showWarningMessage("Could not resolve the selected chat diagnostic.");
        return;
      }
      if (details.fullDiagnosticsPath) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(details.fullDiagnosticsPath));
        await showChatDiagnosticDocument(document);
        return;
      }
      const uri = chatDiagnosticUri(details);
      const content = `${JSON.stringify({
        chatSession: details.conversationLabel,
        diagnosticsLevel: details.diagnosticsLevel,
        ...details.metadata
      }, null, 2)}\n`;
      if (chatDiagnosticContents.get(uri.toString()) !== content) {
        chatDiagnosticContents.set(uri.toString(), content);
        chatDiagnosticChanged.fire(uri);
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await showChatDiagnosticDocument(document);
    }),
    vscode.commands.registerCommand("cmsisDev.openRunOutputPreview", async (uri: unknown, preserveFocus = false) => {
      const targetUri = toFileUri(uri);
      if (!targetUri) {
        vscode.window.showWarningMessage("Could not resolve the selected run output path.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(targetUri);
      await vscode.window.showTextDocument(document, {
        preview: true,
        preserveFocus
      });
      if (preserveFocus) return;
      const runOutputItem = await runsProvider.revealableOutputForUri(targetUri);
      if (runOutputItem) {
        await runsTreeView.reveal(runOutputItem, { select: true, focus: true });
      }
    }),
    vscode.commands.registerCommand(
      "cmsisDev.deleteRuns",
      async (item?: unknown, selectedItems?: readonly unknown[]) => {
        const targets = resolveRunDeletionTargets(item, selectedItems, runsTreeView.selection);
        if (targets.length === 0) {
          vscode.window.showWarningMessage("No run outputs selected for deletion.");
          return;
        }

        const detailLines = targets.slice(0, 8).map((target) => path.basename(target.uri.fsPath));
        if (targets.length > detailLines.length) {
          detailLines.push(`...and ${targets.length - detailLines.length} more`);
        }

        const confirmation = await vscode.window.showWarningMessage(
          targets.length === 1
            ? `Delete run output '${path.basename(targets[0].uri.fsPath)}' and its related files?`
            : `Delete ${targets.length} run outputs and their related files?`,
          {
            modal: true,
            detail: [
              "This removes the output and its related files from disk.",
              ...detailLines
            ].join("\n")
          },
          "Delete"
        );
        if (confirmation !== "Delete") {
          return;
        }

        let deletedRuns = 0;
        const failedFiles: string[] = [];
        for (const target of targets) {
          if (isRunWritePending(target.uri.fsPath)) {
            failedFiles.push(`${target.uri.fsPath} (run in progress)`);
            continue;
          }
          let deletedAnyForRun = false;
          for (const relatedPath of getRelatedRunFilePaths(target.uri.fsPath)) {
            try {
              await fs.rm(relatedPath, { force: true });
              deletedAnyForRun = true;
            } catch {
              failedFiles.push(relatedPath);
            }
          }

          if (deletedAnyForRun) {
            deletedRuns += 1;
          }
        }

        await runsProvider.refresh();
        await updateActiveOutputContexts(vscode.window.activeTextEditor, runsProvider, runsTreeView);

        if (failedFiles.length > 0) {
          vscode.window.showWarningMessage(
            `Deleted ${deletedRuns} run ${deletedRuns === 1 ? "output" : "outputs"}, but some related files could not be removed.`
          );
          return;
        }

        vscode.window.showInformationMessage(
          `Deleted ${deletedRuns} run ${deletedRuns === 1 ? "output" : "outputs"} and related files.`
        );
      }
    ),
    vscode.commands.registerCommand("cmsisDev.refreshWorkflows", watchCatalog),
    vscode.commands.registerCommand("cmsisDev.selectReasoningEffort", async () => {
      await selectReasoningEffort(actionsTreeView);
    }),
    vscode.commands.registerCommand("cmsisDev.configureIntegrations", async () => {
      await configureIntegrations(languageModelProvider, actionsTreeView);
    }),
    vscode.commands.registerCommand("cmsisDev.manageLanguageModelProvider", async () => {
      await manageCmsisDevLanguageModelProvider(languageModelProvider);
    }),
    vscode.commands.registerCommand("cmsisDev.manageGitHubToken", async () => {
      await manageGitHubToken();
    }),
    vscode.commands.registerCommand("cmsisDev.refreshLanguageModelProvider", async () => {
      await refreshCmsisDevLanguageModelProvider(languageModelProvider);
    }),
    vscode.commands.registerCommand("cmsisDev.setGitHubToken", async () => {
      const token = await vscode.window.showInputBox({
        title: "Set GitHub Token",
        prompt: "Enter a GitHub personal access token with repo scope",
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim().length > 0 ? null : "Token cannot be empty")
      });

      if (!token) {
        return;
      }

      await setGitHubToken(token);
      vscode.window.showInformationMessage("CMSIS-Dev GitHub token saved in SecretStorage.");
    }),
    vscode.commands.registerCommand("cmsisDev.clearGitHubToken", async () => {
      await clearGitHubToken();
      vscode.window.showInformationMessage("CMSIS-Dev GitHub token removed from SecretStorage.");
    }),
    vscode.commands.registerCommand("cmsisDev.openReasoningForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? openReasoningForOutputUri(targetUri) : openReasoningForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.postCommentForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? postCommentForOutputUri(targetUri) : postCommentForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.openPrForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? openPrForOutputUri(targetUri) : openPrForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.openIssueForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? openIssueForOutputUri(targetUri) : openIssueForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.openWorkflowRunForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? openWorkflowRunForOutputUri(targetUri) : openWorkflowRunForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.startWorkForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri
        ? startWorkForOutputUri(targetUri)
        : startWorkForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.createPrForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri
        ? createPrForOutputUri(targetUri)
        : createPrForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.reviewCommitForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri
        ? reviewCommitForOutputUri(targetUri)
        : reviewCommitForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.submitPrForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? submitPrForOutputUri(targetUri) : submitPrForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.fixInChatForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri ? fixInChatForOutputUri(targetUri) : fixInChatForActiveOutput());
    }),
    vscode.commands.registerCommand("cmsisDev.openDemoStoryboard", async (item?: unknown) => {
      const { openDemoStoryboardForRun } = await import("./workflows/createDemo");
      await openDemoStoryboardForRun(resolveRunOutputUri(item) ?? vscode.window.activeTextEditor?.document.uri);
    }),
    vscode.commands.registerCommand("cmsisDev.renderDemoVideo", async (item?: unknown) => {
      const { renderDemoForRun } = await import("./workflows/createDemo");
      const result = await renderDemoForRun(resolveRunOutputUri(item) ?? vscode.window.activeTextEditor?.document.uri, context.globalStorageUri.fsPath);
      await runsProvider.refresh();
      return result;
    }),
    vscode.commands.registerCommand("cmsisDev.openDemoVideo", async (item?: unknown) => {
      const { openDemoVideoForRun } = await import("./workflows/createDemo");
      await openDemoVideoForRun(resolveRunOutputUri(item));
    }),
    vscode.commands.registerCommand("cmsisDev.commitChangesForActiveOutput", async (item?: unknown) => {
      const targetUri = resolveRunOutputUri(item);
      await (targetUri
        ? commitChangesForOutputUri(targetUri)
        : commitChangesForActiveOutput());
    })
  );

  await pruneSavedRuns();
  await watchCatalog();
  for (const document of vscode.workspace.textDocuments) {
    await validateWorkflowTextDocument(document, workflowDiagnostics);
  }
  await updateActiveOutputContexts(vscode.window.activeTextEditor, runsProvider, runsTreeView);
}

function getSourceControlRoot(sourceControl?: vscode.SourceControl): string | undefined {
  const root = sourceControl?.rootUri;
  return root?.scheme === "file" ? root.fsPath : undefined;
}

function resolveRunDeletionTargets(
  item: unknown,
  selectedItems: readonly unknown[] | undefined,
  currentSelection: readonly unknown[]
): RunOutputItem[] {
  const clickedItem = isRunOutputItem(item) ? item : undefined;
  const candidates =
    selectedItems && selectedItems.length > 0
      ? selectedItems
      : clickedItem && currentSelection.some((selected) => isRunOutputItem(selected) && selected.uri.fsPath === clickedItem.uri.fsPath)
        ? currentSelection
        : clickedItem
          ? [clickedItem]
          : [...currentSelection];

  const unique = new Map<string, RunOutputItem>();
  for (const candidate of candidates) {
    if (!isRunOutputItem(candidate)) {
      continue;
    }

    unique.set(candidate.uri.fsPath.toLowerCase(), candidate);
  }

  return Array.from(unique.values());
}

function isRunOutputItem(value: unknown): value is RunOutputItem {
  if (!(value instanceof RunOutputItem)) {
    return false;
  }

  return value.uri instanceof vscode.Uri && typeof value.modifiedAt === "number";
}

function resolveRunOutputUri(value: unknown): vscode.Uri | undefined {
  if (isRunOutputItem(value)) {
    return value.uri;
  }

  return toFileUri(value);
}

function toFileUri(value: unknown): vscode.Uri | undefined {
  if (value instanceof vscode.Uri) {
    return value.scheme === "file" ? value : undefined;
  }

  if (typeof value === "string" && value.trim().length > 0) {
    if (/^file:/i.test(value)) {
      const uri = vscode.Uri.parse(value);
      return uri.scheme.toLowerCase() === "file" ? uri : undefined;
    }
    return vscode.Uri.file(value);
  }

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.fsPath === "string" && record.fsPath.trim().length > 0) {
      return vscode.Uri.file(record.fsPath);
    }

    if (typeof record.path === "string" && typeof record.scheme === "string" && record.scheme === "file") {
      return vscode.Uri.from({
        scheme: "file",
        authority: typeof record.authority === "string" ? record.authority : "",
        path: record.path,
        query: typeof record.query === "string" ? record.query : "",
        fragment: typeof record.fragment === "string" ? record.fragment : ""
      });
    }
  }

  return undefined;
}

async function chooseWorkflow(provider: ActionsProvider): Promise<WorkflowDefinition | undefined> {
  await provider.refresh();
  const workflows = provider.getWorkflows();
  if (workflows.length === 0) {
    vscode.window.showInformationMessage("No workflows found. Check the bundled workflow files or create workspace overrides.");
    return undefined;
  }

  const pick = await vscode.window.showQuickPick(
    workflows.map((workflow) => ({
      label: workflow.title,
      iconPath: getActionThemeIcon(workflow.id),
      description: workflow.id,
      detail: workflow.description,
      workflow
    })),
    { placeHolder: "Choose an AI Action" }
  );

  return pick?.workflow;
}

async function resolveWorkflowById(workflowId: string): Promise<WorkflowDefinition | undefined> {
  const workflows = await loadWorkflowDefinitions();
  return workflows.find((workflow) => workflow.id === workflowId);
}

async function updateActionsViewDescription(actionsTreeView: vscode.TreeView<unknown>): Promise<void> {
  actionsTreeView.description = undefined;
}

async function selectReasoningEffort(actionsTreeView: vscode.TreeView<unknown>): Promise<void> {
  const configuredEffort = getConfiguredReasoningEffort();
  const currentReasoningLevel = formatReasoningEffortLabel(configuredEffort);
  const selected = await vscode.window.showQuickPick(
    [
      {
        label: "Default",
        description: !configuredEffort ? "Current selection" : undefined,
        detail: "Do not send a CMSIS-Dev reasoning.effort override.",
        effort: undefined
      },
      ...CMSIS_DEV_REASONING_EFFORTS.map((effort) => ({
        label: effort,
        description: configuredEffort === effort ? "Current selection" : undefined,
        detail: formatReasoningEffortLabel(effort),
        effort
      }))
    ],
    {
      title: `Set CMSIS-Dev Reasoning Level (${currentReasoningLevel})`,
      placeHolder: "Choose the reasoning.effort value CMSIS-Dev should send for supported models"
    }
  );
  if (!selected) {
    return;
  }

  await updateConfiguredReasoningEffort(selected.effort);
  await updateActionsViewDescription(actionsTreeView);
}

async function manageGitHubToken(): Promise<void> {
  const hasToken = Boolean(await getGitHubToken());
  const action = await vscode.window.showQuickPick(
    [
      {
        label: "Set GitHub Token",
        detail: "Store a GitHub personal access token in SecretStorage.",
        value: "set"
      },
      {
        label: "Clear GitHub Token",
        detail: hasToken ? "Remove the stored GitHub token from SecretStorage." : "No GitHub token is currently stored.",
        value: "clear"
      }
    ],
    {
      title: "Manage GitHub Token",
      placeHolder: "Choose a GitHub token action"
    }
  );

  if (!action) {
    return;
  }

  if (action.value === "set") {
    await vscode.commands.executeCommand("cmsisDev.setGitHubToken");
    return;
  }

  if (!hasToken) {
    vscode.window.showInformationMessage("No CMSIS-Dev GitHub token is currently stored.");
    return;
  }

  await vscode.commands.executeCommand("cmsisDev.clearGitHubToken");
}

async function configureIntegrations(
  languageModelProvider: ReturnType<typeof registerCmsisDevLanguageModelProvider>,
  actionsTreeView: vscode.TreeView<unknown>
): Promise<void> {
  const hasGitHubToken = Boolean(await getGitHubToken());
  const selected = await vscode.window.showQuickPick(
    [
      {
        label: "Language Model Provider",
        detail: "Configure the CMSIS-Dev OpenAI-compatible provider URL, API key, and model validation.",
        action: "provider"
      },
      {
        label: hasGitHubToken ? "GitHub Token" : "GitHub Token (Setup Recommended)",
        detail: hasGitHubToken
          ? "Set or clear the GitHub token used for PR and issue workflows."
          : "Configure the GitHub token used for PR and issue workflows.",
        action: "github"
      }
    ],
    {
      title: "Configure CMSIS-Dev Integrations",
      placeHolder: "Choose what you want to configure"
    }
  );

  if (!selected) {
    return;
  }

  if (selected.action === "provider") {
    await manageCmsisDevLanguageModelProvider(languageModelProvider);
    return;
  }

  await manageGitHubToken();
}

function createWorkflowWatcher(configuredPath: string): vscode.FileSystemWatcher {
  const singleFile = /\.ya?ml$/i.test(configuredPath);
  if (path.isAbsolute(configuredPath)) {
    const directory = singleFile ? path.dirname(configuredPath) : configuredPath;
    const pattern = singleFile ? path.basename(configuredPath) : "*.{yml,yaml}";
    return vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(directory, pattern));
  }
  const relative = configuredPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return vscode.workspace.createFileSystemWatcher(
    singleFile ? "**/" + relative : "**/" + relative + "/*.{yml,yaml}"
  );
}

async function updateActiveOutputContexts(
  editor: vscode.TextEditor | undefined,
  runsProvider?: RunsProvider,
  runsTreeView?: vscode.TreeView<RunOutputItem | unknown>
): Promise<void> {
  const followUpState = await getActiveOutputFollowUpState(editor);
  await Promise.all([
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canOpenReasoning", followUpState.canOpenReasoning),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canOpenPr", followUpState.canOpenPr),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canOpenIssue", followUpState.canOpenIssue),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canOpenWorkflowRun", followUpState.canOpenWorkflowRun),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canPostComment", followUpState.canPostComment),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canSubmitPr", followUpState.canSubmitPr),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canCommitChanges", followUpState.canCommitChanges),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canExecute", followUpState.canExecuteInChat),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canPlanNextSteps", followUpState.canPlanNextSteps),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canStartWork", followUpState.canStartWork),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canCreatePr", followUpState.canCreatePr),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canReviewCommit", followUpState.canReviewCommit),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canRenderDemoVideo", followUpState.canRenderDemoVideo),
    vscode.commands.executeCommand("setContext", "cmsisDev.activeOutput.canOpenDemoStoryboard", followUpState.canOpenDemoStoryboard)
  ]);

  if (!editor || !runsProvider || !runsTreeView?.visible) {
    return;
  }

  const runOutputItem = await runsProvider.revealableOutputForUri(editor.document.uri);
  if (runOutputItem) {
    await runsTreeView.reveal(runOutputItem, { select: true, focus: false });
  }
}
