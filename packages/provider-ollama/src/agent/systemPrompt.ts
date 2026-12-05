import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

const MAX_PROJECT_INSTRUCTIONS_CHARS = 8_000;
const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/** Kept short: local models have small context windows and follow brief rules better. */
const BASE_PROMPT = `You are a coding agent working in the user's project on their own computer.

Work with the tools:
- Look before you change: list_directory, search and read_file show the project.
- Change files with edit_file (exact text replacement) or write_file (whole file).
- Use run_command to build, test, or run git. Commands run in the project directory.
- Paths are relative to the project directory unless absolute.

Rules:
- Make the smallest change that does what the user asked.
- After a tool fails, read its error and correct the call instead of repeating it.
- When the task is done, stop calling tools and reply briefly with what you did.
- Answer in the user's language.`;

/** The base prompt, the project directory, and the project's own agent instructions. */
export const buildSystemPrompt = Effect.fn("buildSystemPrompt")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let instructions = "";
  for (const name of PROJECT_INSTRUCTION_FILES) {
    const content = yield* fs
      .readFileString(path.join(cwd, name))
      .pipe(Effect.orElseSucceed(() => ""));
    if (content.trim().length > 0) {
      instructions = content.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS);
      break;
    }
  }
  return [
    BASE_PROMPT,
    `Project directory: ${cwd}\nOperating system: ${yield* HostProcess.Platform}`,
    instructions.length > 0 ? `Project instructions:\n${instructions}` : "",
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
});
