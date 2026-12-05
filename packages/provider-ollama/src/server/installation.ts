import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

/** Only a server on this machine can be checked for an installation. */
export function isLocalOllamaUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.startsWith("127.");
  } catch {
    return false;
  }
}

/** Where the official installers put Ollama when its command is not on PATH. */
function knownOllamaLocations(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  switch (platform) {
    case "darwin":
      return [
        "/Applications/Ollama.app",
        ...(env.HOME ? [`${env.HOME}/Applications/Ollama.app`] : []),
      ];
    case "win32":
      return env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}\\Programs\\Ollama\\ollama.exe`] : [];
    default:
      return ["/usr/local/bin/ollama", "/usr/bin/ollama", "/snap/bin/ollama"];
  }
}

/** The Ollama command or app on this machine, or null when it is not installed. */
export const findOllamaInstallation = Effect.fn("findOllamaInstallation")(function* () {
  const onPath = yield* resolveCommandPath("ollama");
  if (onPath !== null) return onPath;
  const fs = yield* FileSystem.FileSystem;
  const candidates = knownOllamaLocations(
    yield* HostProcess.Platform,
    yield* HostProcess.Environment,
  );
  for (const candidate of candidates) {
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate;
  }
  return null;
});
