import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError } from "effect/http";

import { OllamaSettings } from "../settings.ts";
import { checkOllamaProviderStatus } from "./status.ts";

const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "refused" }),
    }),
  ),
);

const decodeSettings = Schema.decodeSync(OllamaSettings);

/** Ollama is down; the app exists only where `installedAt` says. */
const check = (baseUrl: string, installedAt: string | null) =>
  checkOllamaProviderStatus(decodeSettings({ enabled: true, baseUrl })).pipe(
    Effect.provideService(HttpClient.HttpClient, unreachable),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: (path) => Effect.succeed(path === installedAt) }),
    ),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Environment, { PATH: "", HOME: "/Users/me" }),
    Effect.provide(NodePath.layer),
  );

describe("checkOllamaProviderStatus", () => {
  it.effect("tells a missing install from a stopped one, and leaves remote servers alone", () =>
    Effect.gen(function* () {
      const missing = yield* check("http://localhost:11434", null);
      assert.strictEqual(missing.installed, false);
      assert.include(missing.message, "not installed");

      const stopped = yield* check("http://127.0.0.1:11434", "/Applications/Ollama.app");
      assert.strictEqual(stopped.installed, true);
      assert.include(stopped.message, "installed but not running");

      const remote = yield* check("http://gpu-box:11434", null);
      assert.strictEqual(remote.installed, true);
      assert.include(remote.message, "Could not reach Ollama at http://gpu-box:11434");
    }),
  );
});
