import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { buildScheduledSendInput } from "@t3tools/client-runtime/scheduled-send";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { collectInlineContextIds } from "../../lib/composerContextReferences";
import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Thread } from "../../types";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";

const SCHEDULED_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/**
 * Sends the composer's text into the thread later, as a one-time scheduled task bound to it.
 * Null where that can't work: drafts, servers without one-time schedules, or no permission.
 */
export function useScheduleSend(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Thread | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly hasText: boolean;
  readonly promptRef: React.RefObject<string>;
  readonly composerRef: React.RefObject<ChatComposerHandle | null>;
}): (() => void) | null {
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironment(input.environmentId);
  const canSchedule = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(input.environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "composer schedule send",
  });
  const clearComposerContent = useComposerDraftStore((store) => store.clearComposerContent);
  const { thread, composerDraftTarget, promptRef, composerRef, environmentId } = input;
  const offersOnce = environment?.serverConfig?.environment.capabilities.oneTimeSchedules === true;
  if (thread === null || !offersOnce || !canSchedule || !input.hasText) return null;

  return () => {
    void (async () => {
      const text = promptRef.current;
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      // Scheduled runs carry the prompt text only.
      if (
        (draft !== null && composerDraftHasUserContent({ ...draft, prompt: "" })) ||
        collectInlineContextIds(text).length > 0
      ) {
        toastManager.add({
          type: "error",
          title: gt("Only text can be scheduled"),
          description: gt("Remove attachments and context from the message, then try again."),
        });
        return;
      }
      const choice = await requestCustomSnooze("send");
      if (choice === null) return;
      const upsertInput = buildScheduledSendInput({
        prompt: text,
        runAt: choice.snoozedUntil,
        thread,
        creationSource: "web",
      });
      if (upsertInput === null) return;
      const result = await upsertTask({ environmentId, input: upsertInput });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt("Could not schedule message"),
            description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
          });
        }
        return;
      }
      // Keep anything typed while the dialog was open.
      if (promptRef.current === text) {
        promptRef.current = "";
        clearComposerContent(composerDraftTarget);
        composerRef.current?.resetCursorState();
      }
      toastManager.add({
        type: "success",
        title: gt("Message scheduled"),
        description: gt("Sends {time}. Find it under Automations in thread details.", {
          time: SCHEDULED_TIME_FORMATTER.format(new Date(choice.snoozedUntil)),
        }),
      });
    })();
  };
}
