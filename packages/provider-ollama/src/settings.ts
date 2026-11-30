/**
 * Ollama instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-ollama/settings
 */
import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  ProviderDriverKind,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OLLAMA_DRIVER_KIND = ProviderDriverKind.make("ollama");
const DEFAULT_OLLAMA_URL = "http://localhost:11434";
export const DEFAULT_OLLAMA_CONTEXT_WINDOW = 32_768;

export const OllamaSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    baseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Ollama URL",
        description: "The Ollama server that runs the models. Nothing is sent anywhere else.",
        providerSettingsForm: { placeholder: DEFAULT_OLLAMA_URL, clearWhenEmpty: "omit" },
      }),
    ),
    contextWindow: TrimmedString.check(Schema.isPattern(/^(\d{4,7})?$/)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Context window",
        description: "Tokens the model keeps in mind. Larger windows need more memory.",
        providerSettingsForm: {
          placeholder: String(DEFAULT_OLLAMA_CONTEXT_WINDOW),
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["baseUrl", "contextWindow"],
  },
);
export type OllamaSettings = typeof OllamaSettings.Type;

export const ollamaBaseUrl = (settings: Pick<OllamaSettings, "baseUrl">) =>
  (settings.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/u, "");

export const ollamaContextWindow = (settings: Pick<OllamaSettings, "contextWindow">) =>
  settings.contextWindow === "" ? DEFAULT_OLLAMA_CONTEXT_WINDOW : Number(settings.contextWindow);
