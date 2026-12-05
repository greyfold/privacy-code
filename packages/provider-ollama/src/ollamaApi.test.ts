import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import { streamOllamaChat } from "./ollamaApi.ts";

const serving = (status: number, body: string, sent: Array<unknown>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag === "Uint8Array") {
        sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      }
      return HttpClientResponse.fromWeb(request, new Response(body, { status }));
    }),
  );

const chat = (status: number, body: string, sent: Array<unknown> = []) =>
  streamOllamaChat("http://ollama.test", {
    model: "qwen3:8b",
    messages: [{ role: "user", content: "hi" }],
    contextWindow: 16_384,
    replyLimit: 4_096,
  }).pipe(
    Stream.runCollect,
    Effect.provideService(HttpClient.HttpClient, serving(status, body, sent)),
  );

describe("streamOllamaChat", () => {
  it.effect("reads NDJSON chunks, including tool calls and the final counts", () =>
    Effect.gen(function* () {
      const sent: Array<unknown> = [];
      const chunks = yield* chat(
        200,
        [
          '{"message":{"content":"Hel"}}',
          "",
          '{"message":{"content":"lo","tool_calls":[{"function":{"name":"read_file","arguments":{"path":"a.ts"}}}]}}',
          '{"done":true,"done_reason":"stop","prompt_eval_count":10,"eval_count":2}',
        ].join("\n"),
        sent,
      );
      assert.deepStrictEqual((sent[0] as { options: unknown }).options, {
        num_ctx: 16_384,
        num_predict: 4_096,
      });
      assert.deepStrictEqual(
        chunks.map((chunk) => chunk.message?.content ?? null),
        ["Hel", "lo", null],
      );
      assert.deepStrictEqual(chunks[1]?.message?.tool_calls, [
        { function: { name: "read_file", arguments: { path: "a.ts" } } },
      ]);
      assert.strictEqual(chunks[2]?.prompt_eval_count, 10);
    }),
  );

  it.effect("fails with Ollama's message, before or during the stream", () =>
    Effect.gen(function* () {
      const rejected = yield* chat(404, '{"error":"model \\"qwen3:8b\\" not found"}').pipe(
        Effect.flip,
      );
      assert.strictEqual(rejected.detail, 'model "qwen3:8b" not found');
      assert.strictEqual(rejected._tag, "OllamaApiError");
      const broken = yield* chat(
        200,
        '{"message":{"content":"a"}}\n{"error":"XML syntax error on line 5: element <function> closed by </parameter>"}',
      ).pipe(Effect.flip);
      assert.strictEqual(
        broken.detail,
        "XML syntax error on line 5: element <function> closed by </parameter>",
      );
      assert.strictEqual(broken._tag, "OllamaReplyError");
    }),
  );
});
