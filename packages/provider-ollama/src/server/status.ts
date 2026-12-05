import type { ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { HttpClient } from "effect/http";
import type * as Path from "effect/Path";

import {
  buildServerProvider,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";

import { listOllamaModels, type OllamaModel, ollamaVersion } from "../ollamaApi.ts";
import { ollamaBaseUrl, type OllamaSettings } from "../settings.ts";
import { findOllamaInstallation, isLocalOllamaUrl } from "./installation.ts";

const OLLAMA_PRESENTATION = {
  displayName: "Ollama",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
} as const;
const OLLAMA_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

const snapshot = (
  settings: OllamaSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  models: ReadonlyArray<OllamaModel> = [],
): ServerProviderDraft =>
  buildServerProvider({
    presentation: OLLAMA_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(
      models.map((model, index): ServerProviderModel => ({
        slug: model.name,
        name: model.name,
        isCustom: false,
        ...(index === 0 ? { isDefault: true } : {}),
        capabilities: OLLAMA_MODEL_CAPABILITIES,
      })),
      settings.customModels,
      OLLAMA_MODEL_CAPABILITIES,
    ),
    probe,
  });

// Nothing to sign in to: the endpoint is the whole account.
const localAuth = (settings: OllamaSettings) =>
  ({
    status: "authenticated",
    type: "customEndpoint",
    endpoint: ollamaBaseUrl(settings),
  }) as const;

export const buildInitialOllamaProviderSnapshot = (
  settings: OllamaSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, (now) =>
    snapshot(settings, DateTime.formatIso(now), {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Ollama..."
        : "Ollama is disabled in Privacy Code settings.",
    }),
  );

export const checkOllamaProviderStatus = Effect.fn("checkOllamaProviderStatus")(function* (
  settings: OllamaSettings,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Ollama is disabled in Privacy Code settings.",
    });
  }
  const baseUrl = ollamaBaseUrl(settings);
  const version = yield* ollamaVersion(baseUrl).pipe(Effect.option);
  if (version._tag === "None") {
    if (!isLocalOllamaUrl(baseUrl)) {
      return snapshot(settings, checkedAt, {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `Could not reach Ollama at ${baseUrl}. Check that it runs on that machine and accepts connections from this one.`,
      });
    }
    const installation = yield* findOllamaInstallation();
    return snapshot(settings, checkedAt, {
      installed: installation !== null,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message:
        installation === null
          ? "Ollama is not installed on this machine. Download it from https://ollama.com/download, then refresh."
          : "Ollama is installed but not running. Open the Ollama app or run `ollama serve`, then refresh.",
    });
  }
  const models = yield* listOllamaModels(baseUrl).pipe(Effect.option);
  if (models._tag === "None") {
    return snapshot(settings, checkedAt, {
      installed: true,
      version: version.value,
      status: "error",
      auth: localAuth(settings),
      message: `Ollama at ${baseUrl} did not list its models.`,
    });
  }
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version: version.value,
      status: models.value.length === 0 ? "warning" : "ready",
      auth: localAuth(settings),
      ...(models.value.length === 0
        ? { message: "No pulled model can use tools. Pull one with `ollama pull <model>`." }
        : {}),
    },
    models.value,
  );
});
