import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { connectMcpServer, replyMessages } from "./mcpClient.ts";

describe("replyMessages", () => {
  it("reads a JSON reply and server-sent events", () => {
    assert.deepStrictEqual(replyMessages("application/json", '{"id":1,"result":{}}'), [
      { id: 1, result: {} },
    ]);
    assert.deepStrictEqual(
      replyMessages(
        "text/event-stream; charset=utf-8",
        'event: message\ndata: {"id":2,\ndata: "result":3}\n\ndata: not json\n\n',
      ),
      [{ id: 2, result: 3 }],
    );
  });
});

describe("connectMcpServer", () => {
  it.effect("initializes, pages through tools, calls one, and ends the session", () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; session: string | undefined }> = [];
      const reply = (request: { id?: number; method: string; params?: { cursor?: string } }) => {
        switch (request.method) {
          case "initialize":
            return { protocolVersion: "2025-06-18" };
          case "tools/list":
            return request.params?.cursor === undefined
              ? {
                  tools: [{ name: "t3_thread_list", annotations: { readOnlyHint: true } }],
                  nextCursor: "2",
                }
              : { tools: [{ name: "t3_thread_send", description: "Send" }] };
          case "tools/call":
            return { content: [{ type: "text", text: "sent" }], isError: false };
          default:
            return undefined;
        }
      };
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const session = request.headers["mcp-session-id"];
          if (request.method === "DELETE") {
            seen.push({ method: "DELETE", session });
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
          }
          const body = JSON.parse(
            new TextDecoder().decode((request.body as { body: Uint8Array }).body),
          ) as { id?: number; method: string };
          seen.push({ method: body.method, session });
          const result = reply(body);
          return HttpClientResponse.fromWeb(
            request,
            result === undefined
              ? new Response(null, { status: 202 })
              : new Response(`data: ${JSON.stringify({ id: body.id, result })}\n\n`, {
                  headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" },
                }),
          );
        }),
      );
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* connectMcpServer({
            name: "t3-code",
            url: "http://t3.test/mcp",
          });
          const tools = yield* connection.listTools;
          const output = yield* connection.callTool("t3_thread_send", { text: "hi" });
          return { tools, output };
        }),
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      assert.deepStrictEqual(
        outcome.tools.map((tool) => [tool.name, tool.readOnly]),
        [
          ["t3_thread_list", true],
          ["t3_thread_send", false],
        ],
      );
      assert.deepStrictEqual(outcome.output, { text: "sent", isError: false });
      assert.deepStrictEqual(seen, [
        { method: "initialize", session: undefined },
        { method: "notifications/initialized", session: "s1" },
        { method: "tools/list", session: "s1" },
        { method: "tools/list", session: "s1" },
        { method: "tools/call", session: "s1" },
        { method: "DELETE", session: "s1" },
      ]);
    }),
  );
});
