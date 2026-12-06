import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";

import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

import { completeOllamaChat } from "../ollamaApi.ts";
import { ollamaBaseUrl, ollamaContextWindow, type OllamaSettings } from "../settings.ts";

const TEXT_GENERATION_TIMEOUT = "3 minutes";

/** Thread titles, commit messages and the like, generated on the same Ollama server. */
export const makeOllamaTextGeneration = Effect.fn("makeOllamaTextGeneration")(function* (
  settings: OllamaSettings,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const run: TextGenerationOperations.Runner = Effect.fn("OllamaTextGeneration.run")(
    function* (request) {
      if (!settings.enabled) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "Ollama is disabled in Privacy Code settings.",
        });
      }
      const reply = yield* completeOllamaChat(ollamaBaseUrl(settings), {
        model: request.modelSelection.model,
        messages: [{ role: "user", content: request.prompt }],
        contextWindow: ollamaContextWindow(settings),
        format: "json",
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.timeout(TEXT_GENERATION_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: request.operation,
              detail:
                cause._tag === "OllamaApiError" ? cause.detail : "Ollama took too long to answer.",
              cause,
            }),
        ),
      );
      return yield* TextGenerationOperations.decodeJsonReply(request, "Ollama", reply);
    },
  );
  return TextGenerationOperations.fromRunner(
    "OllamaTextGeneration",
    TextGenerationOperations.withoutInvestigation("Ollama", run),
  );
});
