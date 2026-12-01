import { assert, describe, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";

import { ollamaPromptFailure } from "./adapter.ts";

describe("ollamaPromptFailure", () => {
  it("shows the agent's own error instead of the generic failure text", () => {
    assert.deepEqual(
      ollamaPromptFailure(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "Could not reach Ollama.",
        }),
      ),
      {
        class: "provider_error",
        message: "Could not reach Ollama.",
        code: "-32603",
        retryable: null,
      },
    );
    assert.equal(ollamaPromptFailure(new Error("pipe closed")).message, "Provider turn failed.");
  });
});
