/**
 * The smallest MCP client over Streamable HTTP that lists and calls tools. T3 gives the agent
 * its own MCP endpoint on this machine (threads, projects, previews), so nothing leaves it.
 *
 * @module provider-ollama/agent/mcpClient
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const MCP_PROTOCOL_VERSION = "2025-06-18";

export class McpClientError extends Schema.TaggedError<McpClientError>()("McpClientError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const JsonRpcMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Null])),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
});
type JsonRpcMessage = typeof JsonRpcMessage.Type;
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRpcMessage));

const InitializeResult = Schema.Struct({ protocolVersion: Schema.optionalKey(Schema.String) });
const decodeInitializeResult = Schema.decodeUnknownEffect(InitializeResult);

const ToolsListResult = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.optionalKey(Schema.String),
      inputSchema: Schema.optionalKey(Schema.Unknown),
      annotations: Schema.optionalKey(
        Schema.Struct({
          title: Schema.optionalKey(Schema.String),
          readOnlyHint: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
  nextCursor: Schema.optionalKey(Schema.String),
});
const decodeToolsList = Schema.decodeUnknownEffect(ToolsListResult);

const CallToolResult = Schema.Struct({
  content: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
  ),
  isError: Schema.optionalKey(Schema.Boolean),
});
const decodeCallToolResult = Schema.decodeUnknownEffect(CallToolResult);

export interface McpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /** The server says the tool changes nothing, so it runs without asking. */
  readonly readOnly: boolean;
}

export interface McpToolOutput {
  readonly text: string;
  readonly isError: boolean;
}

export interface McpConnection {
  readonly name: string;
  readonly listTools: Effect.Effect<ReadonlyArray<McpTool>, McpClientError>;
  readonly callTool: (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<McpToolOutput, McpClientError>;
}

export interface McpHttpServer {
  readonly name: string;
  readonly url: string;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/** A reply is one JSON message or a server-sent event stream of them. */
export function replyMessages(contentType: string, body: string): ReadonlyArray<JsonRpcMessage> {
  const payloads = contentType.toLowerCase().includes("text/event-stream")
    ? body.split(/\r?\n\r?\n/u).map((event) =>
        event
          .split(/\r?\n/u)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n"),
      )
    : [body];
  return payloads.flatMap((payload) =>
    payload.trim().length === 0 ? [] : Option.toArray(decodeMessage(payload)),
  );
}

/** Opens an MCP session that ends with the scope. */
export const connectMcpServer = Effect.fn("connectMcpServer")(function* (server: McpHttpServer) {
  const http = yield* HttpClient.HttpClient;
  const fixedHeaders = Object.fromEntries(
    (server.headers ?? []).map((header) => [header.name, header.value]),
  );
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let nextId = 0;
  const failed = (detail: string) => (cause: unknown) =>
    new McpClientError({ detail: `${server.name}: ${detail}`, cause });

  const headers = () => ({
    ...fixedHeaders,
    accept: "application/json, text/event-stream",
    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === undefined ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const post = Effect.fn("McpClient.post")(function* (message: object) {
    const response = yield* http
      .execute(
        HttpClientRequest.post(server.url).pipe(
          HttpClientRequest.setHeaders(headers()),
          HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
        ),
      )
      .pipe(Effect.mapError(failed("the MCP server did not answer.")));
    sessionId = response.headers["mcp-session-id"] ?? sessionId;
    const body = yield* response.text.pipe(Effect.mapError(failed("the reply broke off.")));
    if (response.status < 200 || response.status >= 300) {
      return yield* new McpClientError({
        detail: `${server.name}: HTTP ${response.status} ${body.slice(0, 200)}`.trim(),
      });
    }
    return replyMessages(response.headers["content-type"] ?? "", body);
  });

  const request = Effect.fn("McpClient.request")(function* (method: string, params: object) {
    const id = nextId++;
    const reply = (yield* post({ id, method, params })).find((message) => message.id === id);
    if (reply === undefined) {
      return yield* new McpClientError({ detail: `${server.name}: no reply to ${method}.` });
    }
    if (reply.error !== undefined) {
      return yield* new McpClientError({ detail: `${server.name}: ${reply.error.message}` });
    }
    return reply.result;
  });

  // Registered before the handshake so a session the server opened is always ended.
  yield* Effect.addFinalizer(() =>
    sessionId === undefined
      ? Effect.void
      : http
          .execute(
            HttpClientRequest.delete(server.url).pipe(HttpClientRequest.setHeaders(headers())),
          )
          .pipe(Effect.ignore),
  );
  const initialized = yield* request("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "privacy-code-ollama", version: "1" },
  }).pipe(
    Effect.flatMap(decodeInitializeResult),
    Effect.mapError((error) =>
      error._tag === "McpClientError" ? error : failed("unexpected initialize reply.")(error),
    ),
  );
  protocolVersion = initialized.protocolVersion ?? MCP_PROTOCOL_VERSION;
  yield* post({ method: "notifications/initialized" });

  const listTools = Effect.gen(function* () {
    const tools: Array<McpTool> = [];
    let cursor: string | undefined;
    do {
      const page = yield* request("tools/list", cursor === undefined ? {} : { cursor }).pipe(
        Effect.flatMap(decodeToolsList),
        Effect.mapError((error) =>
          error._tag === "McpClientError" ? error : failed("unexpected tool list.")(error),
        ),
      );
      for (const tool of page.tools) {
        tools.push({
          name: tool.name,
          title: tool.annotations?.title ?? tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
          readOnly: tool.annotations?.readOnlyHint === true,
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  }).pipe(Effect.withSpan("McpClient.listTools"));

  const callTool = Effect.fn("McpClient.callTool")(function* (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) {
    const result = yield* request("tools/call", { name, arguments: args }).pipe(
      Effect.flatMap(decodeCallToolResult),
      Effect.mapError((error) =>
        error._tag === "McpClientError" ? error : failed(`unexpected reply from ${name}.`)(error),
      ),
    );
    const text = (result.content ?? [])
      .map((item) => (item.type === "text" ? (item.text ?? "") : `[${item.type}]`))
      .join("\n");
    return { text: text || "(no output)", isError: result.isError === true };
  });

  return { name: server.name, listTools, callTool } satisfies McpConnection;
});
