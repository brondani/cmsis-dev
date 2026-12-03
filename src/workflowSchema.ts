import { z } from "zod";
import { interactiveActions, matchesInteractiveActionContract, TRANSCRIBE_ACTION_ID } from "./actionDefinitions";
import { COMMIT_ACTION_ID } from "./commitActionDefinition";

// Skip Zod's browser and dynamic-code probe in the VS Code extension host.
z.config({ jitless: true });

export const workflowInputTypeSchema = z.enum(["text", "github-pr-context", "github-issue-context", "git-local-changes-context", "git-commit-context", "run-output-context", "github-workflow-run-context"]);
export const workflowFollowUpSchema = z.enum(["openReasoning", "openPr", "openIssue", "openWorkflowRun", "postComment", "submitPr", "commitChanges", "fixInChat", "openDemoStoryboard", "renderDemoVideo"]);

const workflowInputSchema = z.object({
  id: z.string().min(1, "Input id is required."),
  label: z.string().min(1, "Input label is required."),
  type: workflowInputTypeSchema.optional(),
  placeholder: z.string().optional(),
  required: z.boolean().optional()
}).strict();

export const normalizedBuiltinWorkflowTypes = new Set([
  "review-pr",
  "review-changes",
  "review-commit",
  "create-pr",
  "explain-issue",
  "explain-ci-failure",
  "plan-next-steps"
]);

export const workflowSchema = z.object({
  id: z.string().min(1, "Workflow id is required."),
  title: z.string().min(1, "Workflow title is required."),
  description: z.string().min(1, "Workflow description is required."),
  type: z.string().min(1, "Workflow type is required."),
  inputs: z.array(workflowInputSchema),
  promptTemplate: z.string().optional(),
  reviewFormat: z.literal("prioritized").optional(),
  followUps: z.array(workflowFollowUpSchema).optional()
}).strict().superRefine((workflow, context) => {
  if (workflow.id === COMMIT_ACTION_ID) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["id"],
      message: `Workflow ID '${COMMIT_ACTION_ID}' is reserved for a built-in interactive Action. Rename the conflicting workflow.`
    });
    return;
  }
  if (workflow.id === TRANSCRIBE_ACTION_ID || workflow.type === TRANSCRIBE_ACTION_ID) {
    if (workflow.id !== TRANSCRIBE_ACTION_ID || workflow.type !== TRANSCRIBE_ACTION_ID) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [workflow.id !== TRANSCRIBE_ACTION_ID ? "id" : "type"],
        message: `Workflow ID '${TRANSCRIBE_ACTION_ID}' is reserved for its guarded interactive Action; keep its type and input contract.`
      });
    }
    if (workflow.inputs.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["inputs"], message: "Transcribe Audio uses an interactive recording picker; inputs must be empty." });
    }
    return;
  }
  const guarded = interactiveActions.get(workflow.id);
  if (guarded) {
    if (!matchesInteractiveActionContract(workflow, guarded)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [workflow.type !== guarded.type ? "type" : "inputs"],
        message: `Workflow ID '${guarded.id}' is reserved for its guarded interactive Action; keep its type and input contract.`
      });
    }
    return;
  }
  if (
    !workflow.inputs.length &&
    !normalizedBuiltinWorkflowTypes.has(workflow.id) &&
    !normalizedBuiltinWorkflowTypes.has(workflow.type)
  ) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["inputs"], message: "At least one input is required." });
  }
});

export const workflowDocumentSchema = z.union([
  workflowSchema,
  z.object({ workflow: workflowSchema }).strict(),
  z.object({ workflows: z.array(workflowSchema).min(1, "At least one workflow is required.") }).strict()
]);
