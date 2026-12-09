import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildScheduledSendInput, scheduledSendTitle } from "./scheduledSend.ts";

const thread = {
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"),
  runtimeMode: "full-access",
  interactionMode: "default",
} as const;
const decodeUpsertInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);

describe("buildScheduledSendInput", () => {
  it("binds a one-time task to the thread that the server accepts", () => {
    const input = buildScheduledSendInput({
      prompt: "  Review the PR\nthen merge it  ",
      runAt: "2026-12-07T08:30:00.000Z",
      thread,
      creationSource: "web",
    });
    expect(input).toMatchObject({
      title: "Review the PR",
      prompt: "Review the PR\nthen merge it",
      schedule: { type: "once", runAt: "2026-12-07T08:30:00.000Z" },
      threadId: thread.id,
      threadMode: "continue",
    });
    expect(() => decodeUpsertInput(input)).not.toThrow();
  });

  it("refuses a blank prompt", () => {
    expect(
      buildScheduledSendInput({
        prompt: " \n ",
        runAt: "2026-12-07T08:30:00Z",
        thread,
        creationSource: "web",
      }),
    ).toBeNull();
  });
});

describe("scheduledSendTitle", () => {
  it.each([
    { name: "long", prompt: "a".repeat(100), title: "a".repeat(80) },
    { name: "cut inside an emoji", prompt: `${"a".repeat(79)}😀`, title: "a".repeat(79) },
  ])("keeps a $name first line valid", ({ prompt, title }) => {
    expect(scheduledSendTitle(prompt)).toBe(title);
  });
});
