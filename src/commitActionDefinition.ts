import { WorkflowDefinition } from "./types";

export const COMMIT_ACTION_ID = "commit-changes";
export const commitActionDefinition: WorkflowDefinition = {
  id: COMMIT_ACTION_ID,
  title: "Commit Changes",
  description: "Review related files and confirm a local commit.",
  type: COMMIT_ACTION_ID,
  inputs: []
};
