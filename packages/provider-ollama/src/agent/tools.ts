import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as AcpSchema from "effect-acp/schema";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

import type { OllamaTool } from "../ollamaApi.ts";

/** Tool output kept in the model's context; small models lose the thread past this. */
const MAX_OUTPUT_CHARS = 24_000;
const MAX_READ_LINES = 2_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_LINES = 200;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
const MAX_COMMAND_TIMEOUT_SECONDS = 600;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

export class ToolError extends Schema.TaggedError<ToolError>()("ToolError", {
  message: Schema.String,
}) {}

export interface ToolContext {
  readonly cwd: string;
}

export interface ToolResult {
  /** What the model reads back. */
  readonly output: string;
  /** What the user sees on the tool card. */
  readonly content: ReadonlyArray<AcpSchema.ToolCallContent>;
}

type ToolServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

interface ToolDefinition<A> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly decodeArguments: (input: unknown) => Effect.Effect<A, Schema.SchemaError>;
  readonly kind: AcpSchema.ToolKind;
  /** Writes and commands wait for the user's approval, or the runtime mode's answer. */
  readonly needsApproval: boolean;
  readonly title: (args: A) => string;
  readonly locations: (
    args: A,
    context: ToolContext,
  ) => Effect.Effect<ReadonlyArray<string>, never, Path.Path>;
  readonly run: (
    args: A,
    context: ToolContext,
  ) => Effect.Effect<ToolResult, ToolError, ToolServices>;
}

const text = (value: string): AcpSchema.ToolCallContent => ({
  type: "content",
  content: { type: "text", text: value },
});

const clip = (value: string) =>
  value.length <= MAX_OUTPUT_CHARS
    ? value
    : `${value.slice(0, MAX_OUTPUT_CHARS)}\n… (${value.length - MAX_OUTPUT_CHARS} more characters cut)`;

const resolvePath = Effect.fn("OllamaTools.resolvePath")(function* (
  context: ToolContext,
  target: string | undefined,
) {
  const path = yield* Path.Path;
  return path.resolve(context.cwd, target ?? ".");
});

const toolError = (message: string) => () => new ToolError({ message });

const readText = Effect.fn("OllamaTools.readText")(
  function* (absolute: string) {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(absolute);
  },
  (effect, absolute) => effect.pipe(Effect.mapError(toolError(`Could not read ${absolute}.`))),
);

const writeText = Effect.fn("OllamaTools.writeText")(
  function* (absolute: string, content: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(absolute), { recursive: true });
    yield* fs.writeFileString(absolute, content);
  },
  (effect, absolute) => effect.pipe(Effect.mapError(toolError(`Could not write ${absolute}.`))),
);

const readIfPresent = Effect.fn("OllamaTools.readIfPresent")(function* (absolute: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false));
  return exists ? Option.some(yield* readText(absolute)) : Option.none<string>();
});

const runProcess = Effect.fn("OllamaTools.runProcess")(function* (
  command: ChildProcess.Command,
  timeoutSeconds: number,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const collected = yield* Effect.all(
    [
      collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_OUTPUT_CHARS * 2 }),
      collectUint8StreamText({ stream: child.stderr, maxBytes: MAX_OUTPUT_CHARS }),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.timeoutOption(`${timeoutSeconds} seconds`));
  return Option.map(collected, ([stdout, stderr, exitCode]) => ({
    stdout: stdout.text,
    stderr: stderr.text,
    exitCode,
  }));
}, Effect.scoped);

// The decoder comes first so the callbacks below infer their arguments from it.
const define = <A>(
  decodeArguments: ToolDefinition<A>["decodeArguments"],
  definition: Omit<ToolDefinition<A>, "decodeArguments">,
): ToolDefinition<A> => ({ ...definition, decodeArguments });

const ReadFileArgs = Schema.Struct({
  path: Schema.String,
  offset: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
});
const readFile = define(Schema.decodeUnknownEffect(ReadFileArgs), {
  name: "read_file",
  description:
    "Read a text file. Lines are numbered from 1. Use offset and limit to read part of a long file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project or absolute." },
      offset: { type: "number", description: "First line to read, from 1." },
      limit: { type: "number", description: `Number of lines to read, at most ${MAX_READ_LINES}.` },
    },
    required: ["path"],
  },
  kind: "read",
  needsApproval: false,
  title: (args) => `Read ${args.path}`,
  locations: (args, context) => Effect.map(resolvePath(context, args.path), (path) => [path]),
  run: Effect.fn("OllamaTools.read_file")(function* (
    args: typeof ReadFileArgs.Type,
    context: ToolContext,
  ) {
    const absolute = yield* resolvePath(context, args.path);
    const lines = (yield* readText(absolute)).split("\n");
    const start = Math.max(1, Math.floor(args.offset ?? 1));
    const count = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(args.limit ?? MAX_READ_LINES)));
    const slice = lines.slice(start - 1, start - 1 + count);
    const numbered = slice.map((line, index) => `${start + index}\t${line}`).join("\n");
    const rest = lines.length - (start - 1 + slice.length);
    const output = clip(rest > 0 ? `${numbered}\n… ${rest} more lines` : numbered);
    return { output: output || "(empty file)", content: [] };
  }),
});

const ListDirectoryArgs = Schema.Struct({ path: Schema.optionalKey(Schema.String) });
const listDirectory = define(Schema.decodeUnknownEffect(ListDirectoryArgs), {
  name: "list_directory",
  description: "List the files and folders in a directory. Folders end with a slash.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory path. Defaults to the project root." },
    },
  },
  kind: "read",
  needsApproval: false,
  title: (args) => `List ${args.path ?? "."}`,
  locations: (args, context) => Effect.map(resolvePath(context, args.path), (path) => [path]),
  run: Effect.fn("OllamaTools.list_directory")(function* (
    args: typeof ListDirectoryArgs.Type,
    context: ToolContext,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolute = yield* resolvePath(context, args.path);
    const names = yield* fs
      .readDirectory(absolute)
      .pipe(Effect.mapError(toolError(`Could not list ${absolute}.`)));
    const entries = yield* Effect.forEach(
      names.filter((name) => !SKIPPED_DIRECTORIES.has(name)).toSorted(),
      (name) =>
        fs.stat(path.join(absolute, name)).pipe(
          Effect.map((info) => (info.type === "Directory" ? `${name}/` : name)),
          Effect.orElseSucceed(() => name),
        ),
    );
    const shown = entries.slice(0, MAX_LIST_ENTRIES).join("\n");
    const output =
      entries.length > MAX_LIST_ENTRIES
        ? `${shown}\n… ${entries.length - MAX_LIST_ENTRIES} more entries`
        : shown;
    return { output: output || "(empty directory)", content: [] };
  }),
});

const SearchArgs = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optionalKey(Schema.String),
});
const search = define(Schema.decodeUnknownEffect(SearchArgs), {
  name: "search",
  description:
    "Search file contents with a regular expression. Returns matching lines as path:line:text.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for." },
      path: {
        type: "string",
        description: "File or directory to search. Defaults to the project.",
      },
    },
    required: ["pattern"],
  },
  kind: "search",
  needsApproval: false,
  title: (args) => `Search for ${args.pattern}`,
  locations: () => Effect.succeed([]),
  run: Effect.fn("OllamaTools.search")(function* (
    args: typeof SearchArgs.Type,
    context: ToolContext,
  ) {
    const target = yield* resolvePath(context, args.path);
    const options = { cwd: context.cwd };
    // ripgrep respects .gitignore; grep is the fallback where it is not installed.
    const result = yield* runProcess(
      ChildProcess.make(
        "rg",
        [
          "--line-number",
          "--no-heading",
          "--color=never",
          "--max-columns=300",
          "-e",
          args.pattern,
          target,
        ],
        options,
      ),
      30,
    ).pipe(
      Effect.catch(() =>
        runProcess(
          ChildProcess.make(
            "grep",
            [
              "-rnI",
              "--exclude-dir=.git",
              "--exclude-dir=node_modules",
              "-e",
              args.pattern,
              target,
            ],
            options,
          ),
          30,
        ),
      ),
      Effect.mapError(toolError("Search is unavailable: neither rg nor grep could run.")),
    );
    if (Option.isNone(result)) return yield* new ToolError({ message: "Search timed out." });
    const { stdout, stderr, exitCode } = result.value;
    if (exitCode > 1) return yield* new ToolError({ message: stderr.trim() || "Search failed." });
    const lines = stdout.split("\n").filter((line) => line.length > 0);
    const shown = lines.slice(0, MAX_SEARCH_LINES).join("\n");
    const output =
      lines.length > MAX_SEARCH_LINES
        ? `${shown}\n… ${lines.length - MAX_SEARCH_LINES} more matches`
        : shown;
    return { output: clip(output) || "No matches.", content: [] };
  }),
});

const WriteFileArgs = Schema.Struct({ path: Schema.String, content: Schema.String });
const writeFile = define(Schema.decodeUnknownEffect(WriteFileArgs), {
  name: "write_file",
  description:
    "Create a file or replace all of its content. Prefer edit_file to change part of an existing file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project or absolute." },
      content: { type: "string", description: "The whole new content of the file." },
    },
    required: ["path", "content"],
  },
  kind: "edit",
  needsApproval: true,
  title: (args) => `Write ${args.path}`,
  locations: (args, context) => Effect.map(resolvePath(context, args.path), (path) => [path]),
  run: Effect.fn("OllamaTools.write_file")(function* (
    args: typeof WriteFileArgs.Type,
    context: ToolContext,
  ) {
    const absolute = yield* resolvePath(context, args.path);
    const previous = yield* readIfPresent(absolute);
    yield* writeText(absolute, args.content);
    return {
      output: `${Option.isSome(previous) ? "Replaced" : "Created"} ${args.path}.`,
      content: [
        {
          type: "diff",
          path: absolute,
          oldText: Option.getOrNull(previous),
          newText: args.content,
        },
      ],
    };
  }),
});

const EditFileArgs = Schema.Struct({
  path: Schema.String,
  old_text: Schema.String,
  new_text: Schema.String,
  replace_all: Schema.optionalKey(Schema.Boolean),
});
const editFile = define(Schema.decodeUnknownEffect(EditFileArgs), {
  name: "edit_file",
  description:
    "Replace exact text in a file. old_text must match the file exactly, including indentation, and appear once unless replace_all is true. Read the file first.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project or absolute." },
      old_text: { type: "string", description: "The exact text to replace." },
      new_text: { type: "string", description: "The text to put in its place." },
      replace_all: { type: "boolean", description: "Replace every occurrence." },
    },
    required: ["path", "old_text", "new_text"],
  },
  kind: "edit",
  needsApproval: true,
  title: (args) => `Edit ${args.path}`,
  locations: (args, context) => Effect.map(resolvePath(context, args.path), (path) => [path]),
  run: Effect.fn("OllamaTools.edit_file")(function* (
    args: typeof EditFileArgs.Type,
    context: ToolContext,
  ) {
    const absolute = yield* resolvePath(context, args.path);
    const previous = yield* readText(absolute);
    const replaced = applyEdit(previous, args.old_text, args.new_text, args.replace_all === true);
    if (typeof replaced !== "string") return yield* new ToolError({ message: replaced.error });
    yield* writeText(absolute, replaced);
    return {
      output: `Edited ${args.path}.`,
      content: [{ type: "diff", path: absolute, oldText: previous, newText: replaced }],
    };
  }),
});

/** The edited text, or why the edit cannot apply. */
export function applyEdit(
  source: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string | { readonly error: string } {
  if (oldText.length === 0) return { error: "old_text is empty. Use write_file to create a file." };
  const count = source.split(oldText).length - 1;
  if (count === 0) {
    return { error: "old_text was not found. Read the file again and copy the text exactly." };
  }
  if (count > 1 && !replaceAll) {
    return {
      error: `old_text appears ${count} times. Include more surrounding lines, or set replace_all.`,
    };
  }
  return replaceAll ? source.split(oldText).join(newText) : source.replace(oldText, () => newText);
}

const RunCommandArgs = Schema.Struct({
  command: Schema.String,
  timeout_seconds: Schema.optionalKey(Schema.Number),
});
const runCommand = define(Schema.decodeUnknownEffect(RunCommandArgs), {
  name: "run_command",
  description:
    "Run a shell command in the project directory and return its output and exit code. Use it to build, test, run git, or inspect the system.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to run." },
      timeout_seconds: {
        type: "number",
        description: `Stop the command after this many seconds. Default ${DEFAULT_COMMAND_TIMEOUT_SECONDS}, at most ${MAX_COMMAND_TIMEOUT_SECONDS}.`,
      },
    },
    required: ["command"],
  },
  kind: "execute",
  needsApproval: true,
  title: (args) => args.command,
  locations: () => Effect.succeed([]),
  run: Effect.fn("OllamaTools.run_command")(function* (
    args: typeof RunCommandArgs.Type,
    context: ToolContext,
  ) {
    const timeout = Math.min(
      MAX_COMMAND_TIMEOUT_SECONDS,
      Math.max(1, Math.floor(args.timeout_seconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS)),
    );
    const result = yield* runProcess(
      ChildProcess.make(args.command, [], { cwd: context.cwd, shell: true }),
      timeout,
    ).pipe(Effect.mapError(toolError("The command could not start.")));
    if (Option.isNone(result)) {
      return yield* new ToolError({
        message: `The command ran past ${timeout} seconds and was stopped.`,
      });
    }
    const { stdout, stderr, exitCode } = result.value;
    const combined = [stdout.trimEnd(), stderr.trimEnd()]
      .filter((part) => part.length > 0)
      .join("\n");
    const output = clip(`${combined || "(no output)"}\n[exit code ${exitCode}]`);
    return { output, content: [text(output)] };
  }),
});

const OLLAMA_AGENT_TOOLS = [readFile, listDirectory, search, writeFile, editFile, runCommand];
type AnyTool = (typeof OLLAMA_AGENT_TOOLS)[number];

export const ollamaToolSchemas: ReadonlyArray<OllamaTool> = OLLAMA_AGENT_TOOLS.map((tool) => ({
  type: "function",
  function: { name: tool.name, description: tool.description, parameters: tool.parameters },
}));

export const isBuiltInTool = (name: string) =>
  OLLAMA_AGENT_TOOLS.some((tool) => tool.name === name);

/** A tool call the model made, checked against its tool's arguments. */
export interface PreparedToolCall {
  readonly name: string;
  readonly title: string;
  readonly kind: AcpSchema.ToolKind;
  readonly needsApproval: boolean;
  readonly locations: ReadonlyArray<string>;
  readonly run: Effect.Effect<ToolResult, ToolError, ToolServices>;
}

export const prepareToolCall = Effect.fn("prepareToolCall")(function* (
  name: string,
  rawArguments: unknown,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, ToolError, Path.Path> {
  const tool: AnyTool | undefined = OLLAMA_AGENT_TOOLS.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    return yield* new ToolError({
      message: `There is no tool named ${name}. Use one of: ${OLLAMA_AGENT_TOOLS.map((candidate) => candidate.name).join(", ")}.`,
    });
  }
  return yield* prepareWith(tool as ToolDefinition<unknown>, rawArguments, context);
});

const prepareWith = <A>(tool: ToolDefinition<A>, rawArguments: unknown, context: ToolContext) =>
  tool.decodeArguments(rawArguments).pipe(
    Effect.mapError(
      (cause) => new ToolError({ message: `Invalid arguments for ${tool.name}: ${cause.message}` }),
    ),
    Effect.flatMap((args) =>
      Effect.map(tool.locations(args, context), (locations) => ({
        name: tool.name,
        title: tool.title(args),
        kind: tool.kind,
        needsApproval: tool.needsApproval,
        locations,
        run: tool.run(args, context),
      })),
    ),
  );
