import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { buildScheduledSendInput } from "@t3tools/client-runtime/scheduled-send";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Sends the composer's text into the thread later, as a one-time scheduled task bound to it.
 * `onScheduleSend` is null where that can't work: drafts, servers without one-time schedules,
 * no permission, or a draft with attachments or context, which scheduled runs can't carry.
 */
export function useScheduleSend(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell | null;
  readonly serverConfig: ServerConfig | null;
  readonly connected: boolean;
  readonly text: string;
  readonly textOnly: boolean;
  readonly onScheduled: (text: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [pickerOpen, setPickerOpen] = useState(false);
  const canSchedule = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(input.environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "composer schedule send",
    reportFailure: false,
  });
  const { thread, text, environmentId, onScheduled } = input;
  const available =
    thread !== null &&
    input.connected &&
    canSchedule &&
    input.textOnly &&
    text.trim().length > 0 &&
    input.serverConfig?.environment.capabilities.oneTimeSchedules === true;

  const schedule = async (runAt: string) => {
    if (thread === null) return;
    const upsertInput = buildScheduledSendInput({
      prompt: text,
      runAt,
      thread,
      creationSource: "mobile",
    });
    if (upsertInput === null) return;
    const result = await upsertTask({ environmentId, input: upsertInput });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt("Could not schedule message"),
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
        );
      }
      return;
    }
    onScheduled(text);
    Dialog.alert(
      gt("Message scheduled"),
      gt("Sends {time}. Manage it in Settings → Scheduled tasks.", {
        time: new Date(runAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
      }),
    );
  };

  return {
    onScheduleSend: available ? () => setPickerOpen(true) : null,
    pickerOpen,
    closePicker: () => setPickerOpen(false),
    schedule: (runAt: string) => void schedule(runAt),
  };
}
