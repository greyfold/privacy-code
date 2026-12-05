/**
 * The slice of Ollama's native API the provider uses. The native API, unlike its OpenAI and
 * Anthropic shims, takes `num_ctx` per request, so the context window is set here and not on
 * the Ollama server.
 *
 * @module provider-ollama/ollamaApi
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

export class OllamaApiError extends Schema.TaggedError<OllamaApiError>()("OllamaApiError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Ollama accepted the request but stopped the reply, most often because its parser could not
 * read a tool call the model wrote. Another try of the same step usually succeeds.
 */
export class OllamaReplyError extends Schema.TaggedError<OllamaReplyError>()("OllamaReplyError", {
  detail: Schema.String,
}) {}

const decodeVersion = Schema.decodeUnknownEffect(Schema.Struct({ version: Schema.String }));
const decodeTags = Schema.decodeUnknownEffect(
  Schema.Struct({ models: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })) }),
);
const decodeShow = Schema.decodeUnknownEffect(
  Schema.Struct({ capabilities: Schema.optionalKey(Schema.Array(Schema.String)) }),
);

export const OllamaToolCall = Schema.Struct({
  function: Schema.Struct({
    name: Schema.String,
    arguments: Schema.Record(Schema.String, Schema.Json),
  }),
});
export type OllamaToolCall = typeof OllamaToolCall.Type;

const OllamaChatChunk = Schema.Struct({
  message: Schema.optionalKey(
    Schema.Struct({
      content: Schema.optionalKey(Schema.String),
      thinking: Schema.optionalKey(Schema.String),
      tool_calls: Schema.optionalKey(Schema.Array(OllamaToolCall)),
    }),
  ),
  done: Schema.optionalKey(Schema.Boolean),
  done_reason: Schema.optionalKey(Schema.String),
  prompt_eval_count: Schema.optionalKey(Schema.Number),
  eval_count: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});
export type OllamaChatChunk = typeof OllamaChatChunk.Type;
const decodeChatChunk = Schema.decodeUnknownEffect(Schema.fromJsonString(OllamaChatChunk));

export interface OllamaMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly thinking?: string;
  readonly images?: ReadonlyArray<string>;
  readonly tool_calls?: ReadonlyArray<OllamaToolCall>;
  readonly tool_name?: string;
}

export interface OllamaTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  };
}

export interface OllamaChatRequest {
  readonly model: string;
  readonly messages: ReadonlyArray<OllamaMessage>;
  readonly tools?: ReadonlyArray<OllamaTool>;
  readonly contextWindow: number;
  /** Most tokens one reply may write, so a looping model stops instead of filling the context. */
  readonly replyLimit?: number;
  readonly format?: "json";
  readonly think?: boolean;
}

export interface OllamaModel {
  readonly name: string;
  readonly thinking: boolean;
  readonly vision: boolean;
}

const failed = (detail: string) => (cause: unknown) => new OllamaApiError({ detail, cause });

const decodeErrorBody = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const errorBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.text.pipe(
    Effect.flatMap((text) =>
      decodeErrorBody(text).pipe(
        Effect.map((body) => body.error),
        Effect.orElseSucceed(() => text.trim() || `HTTP ${response.status}`),
      ),
    ),
    Effect.orElseSucceed(() => `HTTP ${response.status}`),
  );

const ensureOk = Effect.fn("ensureOk")(function* (response: HttpClientResponse.HttpClientResponse) {
  if (response.status >= 200 && response.status < 300) return response;
  return yield* new OllamaApiError({ detail: yield* errorBody(response) });
});

export const ollamaVersion = Effect.fn("ollamaVersion")(function* (baseUrl: string) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http
    .execute(HttpClientRequest.get(`${baseUrl}/api/version`))
    .pipe(Effect.mapError(failed(`Could not reach Ollama at ${baseUrl}.`)));
  const body = yield* ensureOk(response).pipe(Effect.flatMap((ok) => ok.json));
  return (yield* decodeVersion(body).pipe(
    Effect.mapError(failed("Ollama sent an unexpected version.")),
  )).version;
}, Effect.timeout("5 seconds"));

/** Pulled models that can call tools; Ollama builds without `capabilities` keep every model. */
export const listOllamaModels = Effect.fn("listOllamaModels")(function* (baseUrl: string) {
  const http = yield* HttpClient.HttpClient;
  const tags = yield* http.execute(HttpClientRequest.get(`${baseUrl}/api/tags`)).pipe(
    Effect.flatMap(ensureOk),
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decodeTags),
    Effect.mapError(failed(`Could not list the models on Ollama at ${baseUrl}.`)),
  );
  const models = yield* Effect.forEach(
    tags.models,
    ({ name }) =>
      http
        .execute(
          HttpClientRequest.post(`${baseUrl}/api/show`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ model: name }),
          ),
        )
        .pipe(
          Effect.flatMap(ensureOk),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(decodeShow),
          Effect.map(({ capabilities }): ReadonlyArray<OllamaModel> => {
            if (capabilities !== undefined && !capabilities.includes("tools")) return [];
            return [
              {
                name,
                thinking: capabilities?.includes("thinking") ?? false,
                vision: capabilities?.includes("vision") ?? false,
              },
            ];
          }),
          Effect.orElseSucceed(() => [{ name, thinking: false, vision: false }]),
        ),
    { concurrency: 4 },
  );
  return models.flat();
}, Effect.timeout("15 seconds"));

const chatBody = (request: OllamaChatRequest, stream: boolean) => ({
  model: request.model,
  messages: request.messages,
  ...(request.tools === undefined ? {} : { tools: request.tools }),
  ...(request.format === undefined ? {} : { format: request.format }),
  ...(request.think === undefined ? {} : { think: request.think }),
  stream,
  options: {
    num_ctx: request.contextWindow,
    ...(request.replyLimit === undefined ? {} : { num_predict: request.replyLimit }),
  },
});

/** Streams `/api/chat`; an error Ollama reports mid-stream fails the stream. */
export const streamOllamaChat = (
  baseUrl: string,
  request: OllamaChatRequest,
): Stream.Stream<OllamaChatChunk, OllamaApiError | OllamaReplyError, HttpClient.HttpClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${baseUrl}/api/chat`).pipe(
            HttpClientRequest.bodyJsonUnsafe(chatBody(request, true)),
          ),
        )
        .pipe(
          Effect.mapError(failed(`Could not reach Ollama at ${baseUrl}.`)),
          Effect.flatMap(ensureOk),
        );
      return response.stream.pipe(
        Stream.mapError(failed("The connection to Ollama broke.")),
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.trim().length > 0),
        Stream.mapEffect((line) =>
          decodeChatChunk(line).pipe(
            Effect.mapError(failed("Ollama sent a reply this app cannot read.")),
            Effect.filterOrFail(
              (chunk) => chunk.error === undefined,
              (chunk) => new OllamaReplyError({ detail: chunk.error ?? "Ollama failed." }),
            ),
          ),
        ),
      );
    }),
  );

/** One non-streamed reply, for short structured answers such as thread titles. */
export const completeOllamaChat = Effect.fn("completeOllamaChat")(function* (
  baseUrl: string,
  request: OllamaChatRequest,
) {
  const http = yield* HttpClient.HttpClient;
  const body = yield* http
    .execute(
      HttpClientRequest.post(`${baseUrl}/api/chat`).pipe(
        HttpClientRequest.bodyJsonUnsafe(chatBody(request, false)),
      ),
    )
    .pipe(
      Effect.mapError(failed(`Could not reach Ollama at ${baseUrl}.`)),
      Effect.flatMap(ensureOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError((error) =>
        error._tag === "OllamaApiError" ? error : failed("Ollama did not answer.")(error),
      ),
    );
  const chunk = yield* decodeChatChunk(body).pipe(
    Effect.mapError(failed("Ollama sent a reply this app cannot read.")),
  );
  if (chunk.error !== undefined) return yield* new OllamaApiError({ detail: chunk.error });
  return chunk.message?.content ?? "";
});
