import type { OrchestrationV2CreationSource, ScheduledTaskUpsertInput } from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./state/models.ts";

const MAX_TITLE_LENGTH = 80;

/** The first line of the prompt, cut short like the server cuts prompt-derived task titles. */
export function scheduledSendTitle(prompt: string): string {
  return (prompt.trim().split("\n")[0]?.trim() ?? "")
    .slice(0, MAX_TITLE_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * A one-time task that posts the prompt into the thread at `runAt`, queued behind any running
 * turn. Bound runs follow the thread's current model and workspace, so those fields only fill
 * the schema. Null when there is no text to send.
 */
export function buildScheduledSendInput(input: {
  readonly prompt: string;
  readonly runAt: string;
  readonly thread: Pick<
    EnvironmentThreadShell,
    "id" | "projectId" | "modelSelection" | "runtimeMode" | "interactionMode"
  >;
  readonly creationSource: OrchestrationV2CreationSource;
}): ScheduledTaskUpsertInput | null {
  const prompt = input.prompt.trim();
  const title = scheduledSendTitle(prompt);
  if (prompt.length === 0 || title.length === 0) return null;
  return {
    title,
    prompt,
    enabled: true,
    schedule: { type: "once", runAt: input.runAt },
    projectId: input.thread.projectId,
    threadId: input.thread.id,
    threadMode: "continue",
    workspaceStrategy: { type: "root" },
    modelSelection: input.thread.modelSelection,
    runtimeMode: input.thread.runtimeMode,
    interactionMode: input.thread.interactionMode,
    creationSource: input.creationSource,
  };
}
