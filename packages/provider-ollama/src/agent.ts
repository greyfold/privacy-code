/**
 * Privacy Code's own coding agent. It speaks ACP on stdio, like the other agents T3 runs, and
 * sends prompts only to the configured Ollama server. The server starts it as
 * `__ollama-agent`, so it ships inside the app with no other program to install.
 *
 * @module provider-ollama/agent
 */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { HttpClient } from "effect/http";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpAgent from "effect-acp/agent";
import * as AcpError from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/schema";

import {
  clipToolOutput,
  COMPACTION_THRESHOLD,
  compactHistory,
  dropUnansweredToolCalls,
  estimateTokens,
  replyTokenLimit,
} from "./agent/compaction.ts";
import {
  connectMcpServer,
  type McpConnection,
  type McpHttpServer,
  type McpTool,
} from "./agent/mcpClient.ts";
import { buildSystemPrompt } from "./agent/systemPrompt.ts";
import {
  deleteSession,
  loadSession,
  saveSession,
  type OllamaSession,
} from "./agent/sessionStore.ts";
import {
  isBuiltInTool,
  ollamaToolSchemas,
  type PreparedToolCall,
  prepareToolCall,
  ToolError,
} from "./agent/tools.ts";
import {
  listOllamaModels,
  type OllamaApiError,
  type OllamaMessage,
  type OllamaModel,
  type OllamaReplyError,
  type OllamaTool,
  type OllamaToolCall,
  streamOllamaChat,
} from "./ollamaApi.ts";
import { readOllamaAgentConfig } from "./agent/environment.ts";

const MODEL_CONFIG_ID = "model";
/** Model replies per prompt; a model that keeps calling tools past this is likely looping. */
const MAX_STEPS = 50;
/** Broken or cut-off replies in a row the model may redo before the turn ends. */
const MAX_BROKEN_REPLIES = 2;
const PERMISSION_OPTIONS: ReadonlyArray<AcpSchema.PermissionOption> = [
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

type AgentServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | SecureRandom.SecureRandom;

type StopReason = "end_turn" | "max_tokens" | "max_turn_requests";

/**
 * The prompt as one user message. Attached files arrive as embedded resources or links, and
 * images go to the model only when it can read them.
 */
function promptMessage(
  blocks: ReadonlyArray<AcpSchema.ContentBlock>,
  model: string,
  vision: boolean,
): OllamaMessage {
  const images: Array<string> = [];
  const text = blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return typeof block.text === "string" ? block.text : "";
        case "resource": {
          const resource = block.resource as { uri?: unknown; text?: unknown };
          return typeof resource.text === "string"
            ? `<file path="${String(resource.uri)}">\n${resource.text}\n</file>`
            : `[attached file ${String(resource.uri)}]`;
        }
        case "resource_link":
          return `[attached file ${String(block.uri)}]`;
        case "image":
          if (typeof block.data !== "string") return "";
          if (!vision) return `[an image was attached, but ${model} cannot read images]`;
          images.push(block.data);
          return "";
        default:
          return "";
      }
    })
    .filter((part) => part.length > 0)
    .join("\n\n");
  return { role: "user", content: text, ...(images.length > 0 ? { images } : {}) };
}

/** MCP tools of one session, by the name the model calls. */
interface SessionMcp {
  readonly scope: Scope.Closeable;
  readonly connections: ReadonlyArray<McpConnection>;
  tools: ReadonlyMap<string, { readonly connection: McpConnection; readonly tool: McpTool }>;
}

type AgentSession = OllamaSession & {
  turn: Fiber.Fiber<Result.Result<StopReason, OllamaApiError | OllamaReplyError>> | undefined;
  readonly mcp: SessionMcp;
  /** Tokens the last reply used, which decides when to compact. */
  usedTokens: number;
};

const program = Effect.gen(function* () {
  const agent = yield* EffectAcpAgent.AcpAgent;
  const random = yield* SecureRandom.SecureRandom;
  // ACP handlers run without services, so each one gets the agent's.
  const services = yield* Effect.context<AgentServices>();
  const config = readOllamaAgentConfig(process.env);
  const sessions = new Map<string, AgentSession>();
  let knownModels: ReadonlyArray<OllamaModel> = [];

  const newId = random.uuidV4();
  const update = (sessionId: string, sessionUpdate: AcpSchema.SessionUpdate) =>
    agent.client.sessionUpdate({ sessionId, update: sessionUpdate }).pipe(Effect.ignore);

  const refreshModels = listOllamaModels(config.baseUrl).pipe(
    Effect.tap((models) =>
      Effect.sync(() => {
        knownModels = models;
      }),
    ),
    Effect.mapError((error) =>
      AcpError.AcpRequestError.internalError(
        error._tag === "OllamaApiError"
          ? error.detail
          : `Ollama did not answer at ${config.baseUrl} in time.`,
      ),
    ),
  );

  const configOptions = (session: OllamaSession): ReadonlyArray<AcpSchema.SessionConfigOption> => [
    {
      configId: MODEL_CONFIG_ID,
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        ...knownModels.map((model) => ({ value: model.name, name: model.name })),
        ...(knownModels.some((model) => model.name === session.model)
          ? []
          : [{ value: session.model, name: session.model }]),
      ],
    },
  ];

  const save = (session: OllamaSession) =>
    config.sessionDirectory === undefined
      ? Effect.void
      : saveSession(config.sessionDirectory, session);

  /** Built-in tools win a name clash, then the first server that offers the name. */
  const listMcpTools = Effect.fn("OllamaAgent.listMcpTools")(function* (
    connections: ReadonlyArray<McpConnection>,
  ) {
    const tools = new Map<string, { connection: McpConnection; tool: McpTool }>();
    for (const connection of connections) {
      const listed = yield* connection.listTools.pipe(
        Effect.tapError((error) => Effect.logWarning(error.detail)),
        Effect.orElseSucceed((): ReadonlyArray<McpTool> => []),
      );
      for (const tool of listed) {
        if (!isBuiltInTool(tool.name) && !tools.has(tool.name)) {
          tools.set(tool.name, { connection, tool });
        }
      }
    }
    return tools;
  });

  /** A server that cannot be reached is skipped; the session works without its tools. */
  const openMcp = Effect.fn("OllamaAgent.openMcp")(function* (
    servers: ReadonlyArray<AcpSchema.McpServer>,
  ) {
    const scope = yield* Scope.make();
    const connections: Array<McpConnection> = [];
    for (const server of servers) {
      if (server.type !== "http" || typeof server.url !== "string") continue;
      const connection = yield* connectMcpServer({
        name: String(server.name),
        url: server.url,
        headers: Array.isArray(server.headers)
          ? (server.headers as NonNullable<McpHttpServer["headers"]>)
          : [],
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.tapError((error) => Effect.logWarning(error.detail)),
        Effect.option,
      );
      if (Option.isSome(connection)) connections.push(connection.value);
    }
    return { scope, connections, tools: yield* listMcpTools(connections) } satisfies SessionMcp;
  });

  const sessionTools = (session: AgentSession): ReadonlyArray<OllamaTool> => [
    ...ollamaToolSchemas,
    ...[...session.mcp.tools.values()].map(({ tool }) => ({
      type: "function" as const,
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })),
  ];

  const prepareCall = (
    session: AgentSession,
    call: OllamaToolCall,
  ): Effect.Effect<PreparedToolCall, ToolError, Path.Path> => {
    const mcp = session.mcp.tools.get(call.function.name);
    if (mcp === undefined)
      return prepareToolCall(call.function.name, call.function.arguments, session);
    return Effect.succeed({
      name: mcp.tool.name,
      title: mcp.tool.title,
      kind: mcp.tool.readOnly ? "read" : "other",
      needsApproval: !mcp.tool.readOnly,
      locations: [],
      run: mcp.connection.callTool(mcp.tool.name, call.function.arguments).pipe(
        Effect.mapError((error) => new ToolError({ message: error.detail })),
        Effect.flatMap(({ text, isError }) =>
          isError
            ? Effect.fail(new ToolError({ message: text }))
            : Effect.succeed({
                output: text,
                content: [{ type: "content", content: { type: "text", text } }],
              }),
        ),
      ),
    });
  };

  const closeSession = Effect.fn("OllamaAgent.closeSession")(function* (sessionId: string) {
    const session = sessions.get(sessionId);
    if (session === undefined) return;
    sessions.delete(sessionId);
    if (session.turn !== undefined) yield* Fiber.interrupt(session.turn);
    yield* Scope.close(session.mcp.scope, Exit.void);
  });

  const openSession = Effect.fn("OllamaAgent.openSession")(function* (
    id: string,
    cwd: string,
    restore: boolean,
    mcpServers: ReadonlyArray<AcpSchema.McpServer>,
  ) {
    const models = yield* refreshModels;
    const stored =
      restore && config.sessionDirectory !== undefined
        ? yield* loadSession(config.sessionDirectory, id)
        : Option.none();
    const firstModel = models[0]?.name;
    const model = Option.match(stored, {
      onSome: (value) => value.model,
      onNone: () => firstModel,
    });
    if (model === undefined) {
      return yield* AcpError.AcpRequestError.internalError(
        "Ollama has no models that can use tools. Pull one with `ollama pull <model>`.",
      );
    }
    // A resume of an open session replaces it, closing its MCP connections.
    yield* closeSession(id);
    const session: AgentSession = {
      id,
      cwd,
      model,
      messages: Option.match(stored, {
        onSome: (value) => dropUnansweredToolCalls(value.messages),
        onNone: () => [],
      }),
      alwaysAllowed: new Set<string>(),
      turn: undefined,
      mcp: yield* openMcp(mcpServers),
      usedTokens: 0,
    };
    sessions.set(id, session);
    return session;
  });

  const requireSession = (sessionId: string) => {
    const session = sessions.get(sessionId);
    return session === undefined
      ? Effect.fail(AcpError.AcpRequestError.invalidParams(`Unknown session ${sessionId}.`))
      : Effect.succeed(session);
  };

  /** Runs one tool call and returns what the model reads back. */
  const runToolCall = Effect.fn("OllamaAgent.runToolCall")(function* (
    session: AgentSession,
    call: OllamaToolCall,
  ) {
    const toolCallId = yield* newId;
    const rawInput = call.function.arguments;
    const prepared = yield* prepareCall(session, call).pipe(Effect.result);
    if (prepared._tag === "Failure") {
      yield* update(session.id, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: call.function.name,
        kind: "other",
        status: "failed",
        rawInput,
        content: [{ type: "content", content: { type: "text", text: prepared.failure.message } }],
      });
      return `Error: ${prepared.failure.message}`;
    }
    const tool = prepared.success;
    const locations = tool.locations.map((path) => ({ path }));
    yield* update(session.id, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: tool.title,
      kind: tool.kind,
      status: "pending",
      rawInput,
      locations,
    });
    if (tool.needsApproval && !session.alwaysAllowed.has(tool.name)) {
      const response = yield* agent.client
        .requestPermission({
          sessionId: session.id,
          title: tool.title,
          subject: {
            type: "tool_call",
            toolCall: { toolCallId, title: tool.title, kind: tool.kind, rawInput, locations },
          },
          options: PERMISSION_OPTIONS,
        })
        .pipe(Effect.orElseSucceed(() => ({ outcome: { outcome: "cancelled" as const } })));
      const outcome = response.outcome;
      if (outcome.outcome !== "selected") return yield* Effect.interrupt;
      const chosen = PERMISSION_OPTIONS.find((option) => option.optionId === outcome.optionId);
      if (chosen === undefined || chosen.kind.startsWith("reject")) {
        yield* update(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "failed",
        });
        return "The user rejected this action. Ask them how to continue instead of retrying it.";
      }
      if (chosen.kind === "allow_always") session.alwaysAllowed.add(tool.name);
    }
    yield* update(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
    });
    const result = yield* tool.run.pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* update(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: result.failure.message } }],
      });
      return `Error: ${result.failure.message}`;
    }
    yield* update(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: result.success.content,
    });
    return result.success.output;
  });

  /** Alternates model replies and tool calls until the model answers without tools. */
  const compactIfFull = Effect.fn("OllamaAgent.compactIfFull")(function* (session: AgentSession) {
    if (session.usedTokens < config.contextWindow * COMPACTION_THRESHOLD) return;
    const compacted = yield* compactHistory({
      baseUrl: config.baseUrl,
      model: session.model,
      contextWindow: config.contextWindow,
      messages: session.messages,
    });
    if (compacted === session.messages) return;
    session.messages.splice(0, session.messages.length, ...compacted);
    session.usedTokens = 0;
    yield* update(session.id, {
      sessionUpdate: "agent_thought_chunk",
      messageId: yield* newId,
      content: {
        type: "text",
        text: "Summarized the earlier conversation to stay within the context window.",
      },
    });
    yield* save(session);
  });

  const runTurn = Effect.fn("OllamaAgent.runTurn")(function* (
    session: AgentSession,
    prompt: ReadonlyArray<AcpSchema.ContentBlock>,
  ): Effect.fn.Return<StopReason, OllamaApiError | OllamaReplyError, AgentServices> {
    const system = yield* buildSystemPrompt(session.cwd);
    const capabilities = knownModels.find((model) => model.name === session.model);
    session.messages.push(promptMessage(prompt, session.model, capabilities?.vision === true));
    const replyLimit = replyTokenLimit(config.contextWindow);
    let brokenReplies = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      yield* compactIfFull(session);
      const messageId = yield* newId;
      const reply = { content: "", thinking: "", toolCalls: [] as Array<OllamaToolCall> };
      let doneReason: string | undefined;
      let usedTokens = 0;
      const streamed = yield* streamOllamaChat(config.baseUrl, {
        model: session.model,
        messages: [{ role: "system", content: system }, ...session.messages],
        tools: sessionTools(session),
        contextWindow: config.contextWindow,
        replyLimit,
        ...(capabilities?.thinking === true ? { think: true } : {}),
      }).pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            const { content, thinking: thought, tool_calls: calls } = chunk.message ?? {};
            if (thought) {
              reply.thinking += thought;
              yield* update(session.id, {
                sessionUpdate: "agent_thought_chunk",
                messageId: `${messageId}-thought`,
                content: { type: "text", text: thought },
              });
            }
            if (content) {
              reply.content += content;
              yield* update(session.id, {
                sessionUpdate: "agent_message_chunk",
                messageId,
                content: { type: "text", text: content },
              });
            }
            if (calls) reply.toolCalls.push(...calls);
            if (chunk.done) {
              doneReason = chunk.done_reason;
              usedTokens = (chunk.prompt_eval_count ?? 0) + (chunk.eval_count ?? 0);
            }
          }),
        ),
        Effect.result,
      );
      let retry: { readonly forModel: string; readonly forUser: string } | undefined;
      if (Result.isFailure(streamed)) {
        const error = streamed.failure;
        if (error._tag !== "OllamaReplyError" || brokenReplies >= MAX_BROKEN_REPLIES) {
          return yield* error;
        }
        retry = {
          forModel: `Your last reply stopped with an error: ${error.detail}\nIf you were calling a tool, call it again with well-formed arguments.`,
          forUser: `Ollama stopped the reply with an error (${error.detail}). Asking the model to try again.`,
        };
      } else if (doneReason === "length" && brokenReplies < MAX_BROKEN_REPLIES) {
        retry = {
          forModel: `Your last reply reached the output limit of ${replyLimit} tokens and was cut off, so its tool calls did not run. Continue in smaller steps: keep each file you write short, and split a large one into several files.`,
          forUser:
            "The reply reached the output limit and was cut off. Asking the model to continue in smaller steps.",
        };
      }
      const incomplete = retry !== undefined || doneReason === "length";
      // Keep what the user already saw, but not the tool calls of an incomplete reply: they never ran.
      if (!incomplete || reply.content.length > 0 || reply.thinking.length > 0) {
        session.messages.push({
          role: "assistant",
          content: reply.content,
          ...(reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
          ...(!incomplete && reply.toolCalls.length > 0 ? { tool_calls: reply.toolCalls } : {}),
        });
      }
      if (usedTokens > 0) {
        session.usedTokens = usedTokens;
        yield* update(session.id, {
          sessionUpdate: "usage_update",
          used: usedTokens,
          size: config.contextWindow,
        });
      }
      if (retry !== undefined) {
        brokenReplies++;
        session.messages.push({ role: "user", content: retry.forModel });
        yield* update(session.id, {
          sessionUpdate: "agent_thought_chunk",
          messageId: yield* newId,
          content: { type: "text", text: retry.forUser },
        });
        continue;
      }
      brokenReplies = 0;
      if (doneReason === "length") return "max_tokens";
      if (reply.toolCalls.length === 0) return "end_turn";
      for (const call of reply.toolCalls) {
        const output = clipToolOutput(yield* runToolCall(session, call), config.contextWindow);
        session.messages.push({ role: "tool", tool_name: call.function.name, content: output });
        session.usedTokens += estimateTokens(output);
      }
      // An MCP call can change the tool list, such as T3's tool_search loading more tools.
      if (reply.toolCalls.some((call) => session.mcp.tools.has(call.function.name))) {
        session.mcp.tools = yield* listMcpTools(session.mcp.connections);
      }
      yield* save(session);
    }
    return "max_turn_requests";
  });

  yield* agent.handleInitialize(() =>
    Effect.succeed({
      protocolVersion: 2,
      info: { name: "privacy-code-ollama", version: "1" },
      capabilities: {
        session: {
          prompt: { embeddedContext: {}, image: {} },
          mcp: { http: {} },
          delete: {},
        },
      },
    }),
  );

  yield* agent.handleCreateSession((request) =>
    Effect.gen(function* () {
      const session = yield* openSession(
        yield* newId,
        request.cwd,
        false,
        request.mcpServers ?? [],
      );
      yield* save(session);
      return { sessionId: session.id, configOptions: configOptions(session) };
    }).pipe(Effect.provideContext(services)),
  );

  yield* agent.handleLoadSession((request) =>
    Effect.gen(function* () {
      const session = yield* openSession(
        request.sessionId,
        request.cwd,
        true,
        request.mcpServers ?? [],
      );
      return { configOptions: configOptions(session) };
    }).pipe(Effect.provideContext(services)),
  );

  yield* agent.handleSetSessionConfigOption((request) =>
    Effect.gen(function* () {
      const session = yield* requireSession(request.sessionId);
      if (request.configId !== MODEL_CONFIG_ID || typeof request.value !== "string") {
        return yield* AcpError.AcpRequestError.invalidParams(`Unknown option ${request.configId}.`);
      }
      session.model = request.value;
      yield* save(session);
      return { configOptions: configOptions(session) };
    }).pipe(Effect.provideContext(services)),
  );

  yield* agent.handlePrompt((request) =>
    Effect.gen(function* () {
      const session = yield* requireSession(request.sessionId);
      yield* update(session.id, { sessionUpdate: "state_update", state: "running" });
      const fiber = yield* Effect.forkChild(runTurn(session, request.prompt).pipe(Effect.result));
      session.turn = fiber;
      const exit = yield* Fiber.await(fiber);
      session.turn = undefined;
      yield* save(session);
      // Only a cancel interrupts the turn; the model's own failures arrive as a result.
      if (Exit.isFailure(exit)) {
        yield* update(session.id, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "cancelled",
        });
        return {};
      }
      if (Result.isSuccess(exit.value)) {
        yield* update(session.id, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: exit.value.success,
        });
        return {};
      }
      const message = exit.value.failure.detail;
      yield* update(session.id, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        error: { code: -32603, message },
      });
      return yield* AcpError.AcpRequestError.internalError(message);
    }).pipe(Effect.provideContext(services)),
  );

  yield* agent.handleCancel(({ sessionId }) =>
    Effect.gen(function* () {
      const turn = sessions.get(sessionId)?.turn;
      if (turn !== undefined) yield* Fiber.interrupt(turn);
    }),
  );

  yield* agent.handleCloseSession(({ sessionId }) => closeSession(sessionId).pipe(Effect.as({})));

  // Deleting a thread removes its local history too.
  yield* agent.handleDeleteSession(({ sessionId }) =>
    Effect.gen(function* () {
      yield* closeSession(sessionId);
      if (config.sessionDirectory !== undefined) {
        yield* deleteSession(config.sessionDirectory, sessionId);
      }
      return {};
    }).pipe(Effect.provideContext(services)),
  );

  return yield* Effect.never;
});

// node:http, not fetch: fetch gives up after 300 s without response headers, and Ollama sends
// none until the first token, which a cold model on a long prompt can take longer than that.
const AgentLayer = EffectAcpAgent.layerStdio().pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerNodeHttp, SecureRandom.layerWebCrypto),
  ),
);

export const runOllamaAgent = () =>
  NodeRuntime.runMain(program.pipe(Effect.provide(AgentLayer), Effect.scoped));
