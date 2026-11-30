import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { OllamaToolCall, type OllamaMessage } from "../ollamaApi.ts";

/**
 * A conversation as the model sees it. T3 shows its own copy of the thread, so this is
 * only what lets a resumed session (a new agent process after a restart) remember it.
 */
export interface OllamaSession {
  readonly id: string;
  readonly cwd: string;
  model: string;
  readonly messages: Array<OllamaMessage>;
  /** Tools the user allowed for the rest of the session. */
  readonly alwaysAllowed: Set<string>;
}

const StoredSession = Schema.Struct({
  cwd: Schema.String,
  model: Schema.String,
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["system", "user", "assistant", "tool"]),
      content: Schema.String,
      thinking: Schema.optionalKey(Schema.String),
      tool_calls: Schema.optionalKey(Schema.Array(OllamaToolCall)),
      tool_name: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredSession));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(StoredSession));

// Session ids come from the client on resume; keep them from naming a path outside the store.
const fileName = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9_-]/gu, "_")}.json`;

export const loadSession = Effect.fn("OllamaSessionStore.load")(function* (
  directory: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(directory, fileName(sessionId))).pipe(
    Effect.flatMap(decodeStored),
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<typeof StoredSession.Type>()),
  );
});

/** Best effort: a session that cannot be saved still runs, it only forgets on restart. */
export const saveSession = Effect.fn("OllamaSessionStore.save")(function* (
  directory: string,
  session: OllamaSession,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(directory, fileName(session.id));
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(directory, { recursive: true });
    const json = yield* encodeStored({
      cwd: session.cwd,
      model: session.model,
      // Images are large and the next turn does not need them again.
      messages: session.messages.map(({ images: _images, ...message }) => message),
    });
    yield* fs.writeFileString(`${target}.tmp`, json);
    yield* fs.rename(`${target}.tmp`, target);
  }).pipe(Effect.ignoreCause({ log: true }));
});

export const deleteSession = Effect.fn("OllamaSessionStore.delete")(function* (
  directory: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(path.join(directory, fileName(sessionId))).pipe(Effect.ignore);
});
