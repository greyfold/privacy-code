import { assert, describe, it } from "@effect/vitest";

import type { OllamaMessage } from "../ollamaApi.ts";
import {
  clipToolOutput,
  dropUnansweredToolCalls,
  splitForCompaction,
  transcript,
} from "./compaction.ts";

const user = (content: string): OllamaMessage => ({ role: "user", content });
const assistantCall = (content: string): OllamaMessage => ({
  role: "assistant",
  content,
  tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }],
});
const tool = (content: string): OllamaMessage => ({
  role: "tool",
  tool_name: "read_file",
  content,
});

describe("splitForCompaction", () => {
  it("keeps the newest messages that fit and never starts on a tool result", () => {
    const messages = [user("x".repeat(100)), assistantCall("a"), tool("y".repeat(40)), user("z")];
    const { older, recent } = splitForCompaction(messages, 50);
    // The tool result fits the budget but its call is kept with it.
    assert.deepStrictEqual(recent, messages.slice(1));
    assert.deepStrictEqual(older, messages.slice(0, 1));
  });

  it("keeps the latest message even when it alone exceeds the budget", () => {
    const first = user("a");
    const last = user("b".repeat(500));
    assert.deepStrictEqual(splitForCompaction([first, last], 10), {
      older: [first],
      recent: [last],
    });
    assert.deepStrictEqual(splitForCompaction([], 10), { older: [], recent: [] });
  });
});

describe("transcript", () => {
  it("labels roles, shows tool calls, and keeps the newest text when cut", () => {
    const text = transcript([user("fix it"), assistantCall(""), tool("ok")], 1_000);
    assert.strictEqual(
      text,
      'user: fix it\n\nassistant: \n[called read_file {"path":"a.ts"}]\n\ntool read_file: ok',
    );
    assert.isTrue(transcript([user("a".repeat(50)), user("end")], 20).endsWith("user: end"));
  });
});

describe("clipToolOutput", () => {
  it("keeps a result within a quarter of the context window", () => {
    assert.strictEqual(clipToolOutput("short", 4_096), "short");
    const clipped = clipToolOutput("x".repeat(10_000), 4_096);
    assert.isTrue(clipped.startsWith("x".repeat(4_096)));
    assert.include(clipped, "5904 more characters cut");
  });
});

describe("dropUnansweredToolCalls", () => {
  it("removes tool calls that never got a result, such as one cut off at the output limit", () => {
    const answered = [user("read it"), assistantCall("a"), tool("ok")];
    assert.deepStrictEqual(dropUnansweredToolCalls(answered), answered);
    const cutOff = assistantCall("writing");
    assert.deepStrictEqual(dropUnansweredToolCalls([...answered, cutOff, user("start now")]), [
      ...answered,
      { role: "assistant", content: "writing" },
      user("start now"),
    ]);
  });
});
