/**
 * Ollama silently drops the start of a prompt that outgrows `num_ctx`, which loses the system
 * prompt and the user's request first. Before that happens the agent replaces the oldest
 * messages with a summary the model writes itself, and keeps the recent ones verbatim.
 *
 * @module provider-ollama/agent/compaction
 */
import * as Effect from "effect/Effect";

import { completeOllamaChat, type OllamaMessage } from "../ollamaApi.ts";

/** Compact once a reply has used this share of the context window. */
export const COMPACTION_THRESHOLD = 0.7;
/** Recent history kept verbatim, as a share of the context window. */
const KEPT_SHARE = 0.3;
/** The transcript the summarizer reads, as a share of the context window. */
const SUMMARIZED_SHARE = 0.6;
/** Ollama reports tokens only after a reply, so new tool output is estimated. */
const CHARS_PER_TOKEN = 4;
/** One tool result may fill at most this share of the context window. */
const TOOL_OUTPUT_SHARE = 0.25;
/** One reply may fill at most this share of the context window. */
const REPLY_SHARE = 0.25;
const MAX_TOOL_OUTPUT_IN_TRANSCRIPT = 2_000;
const SUMMARY_PREFIX = "Summary of the earlier conversation:";

const SUMMARY_INSTRUCTIONS = `Summarize the conversation above so the work can continue without it.
Keep: what the user asked for, decisions made, files read or changed (with paths), commands run and their results, errors still open, and what is left to do.
Leave out greetings and anything superseded. Write plain notes, no preamble.`;

const messageChars = (message: OllamaMessage) =>
  message.content.length +
  (message.thinking?.length ?? 0) +
  (message.tool_calls === undefined ? 0 : JSON.stringify(message.tool_calls).length);

export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

export const replyTokenLimit = (contextWindow: number) => Math.floor(contextWindow * REPLY_SHARE);

/**
 * Tool calls never answered by a tool result, such as ones cut off at the output limit, are
 * dropped: they can be huge, and a model reading them would believe they ran.
 */
export const dropUnansweredToolCalls = (
  messages: ReadonlyArray<OllamaMessage>,
): Array<OllamaMessage> =>
  messages.map((message, index) => {
    if (message.tool_calls === undefined || messages[index + 1]?.role === "tool") return message;
    const { tool_calls: _unanswered, ...rest } = message;
    return rest;
  });

/** Cuts a tool result so a single read cannot overflow a small context window. */
export function clipToolOutput(output: string, contextWindow: number): string {
  const max = Math.floor(contextWindow * CHARS_PER_TOKEN * TOOL_OUTPUT_SHARE);
  return output.length <= max
    ? output
    : `${output.slice(0, max)}\n… (${output.length - max} more characters cut; read a smaller range)`;
}

/**
 * Splits history into the part to summarize and the recent part to keep. The kept part never
 * starts with a tool result, since a tool result without its call confuses the model.
 */
export function splitForCompaction(
  messages: ReadonlyArray<OllamaMessage>,
  keepChars: number,
): { readonly older: ReadonlyArray<OllamaMessage>; readonly recent: ReadonlyArray<OllamaMessage> } {
  let start = messages.length;
  let kept = 0;
  while (start > 0 && kept + messageChars(messages[start - 1]!) <= keepChars) {
    start--;
    kept += messageChars(messages[start]!);
  }
  // Always keep the latest message, even when it alone is larger than the budget.
  start = Math.min(start, Math.max(messages.length - 1, 0));
  while (start > 0 && messages[start]!.role === "tool") start--;
  return { older: messages.slice(0, start), recent: messages.slice(start) };
}

/** The older messages as a plain transcript, newest kept when it must be cut. */
export function transcript(messages: ReadonlyArray<OllamaMessage>, maxChars: number): string {
  const lines = messages.map((message) => {
    const calls = (message.tool_calls ?? [])
      .map((call) => `\n[called ${call.function.name} ${JSON.stringify(call.function.arguments)}]`)
      .join("");
    const content =
      message.role === "tool" && message.content.length > MAX_TOOL_OUTPUT_IN_TRANSCRIPT
        ? `${message.content.slice(0, MAX_TOOL_OUTPUT_IN_TRANSCRIPT)}\n… (cut)`
        : message.content;
    const label = message.role === "tool" ? `tool ${message.tool_name ?? ""}`.trim() : message.role;
    return `${label}: ${content}${calls}`;
  });
  const text = lines.join("\n\n");
  return text.length <= maxChars ? text : `… (earlier part cut)\n${text.slice(-maxChars)}`;
}

/** Returns the compacted history, or the same one when there is nothing old enough to fold. */
export const compactHistory = Effect.fn("OllamaAgent.compactHistory")(function* (input: {
  readonly baseUrl: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly messages: ReadonlyArray<OllamaMessage>;
}) {
  const budget = input.contextWindow * CHARS_PER_TOKEN;
  const { older, recent } = splitForCompaction(input.messages, budget * KEPT_SHARE);
  if (older.length === 0) return input.messages;
  const summary = yield* completeOllamaChat(input.baseUrl, {
    model: input.model,
    messages: [
      { role: "user", content: transcript(older, budget * SUMMARIZED_SHARE) },
      { role: "user", content: SUMMARY_INSTRUCTIONS },
    ],
    contextWindow: input.contextWindow,
  });
  const compacted: ReadonlyArray<OllamaMessage> = [
    { role: "user", content: `${SUMMARY_PREFIX}\n${summary.trim()}` },
    ...recent,
  ];
  return compacted;
});
