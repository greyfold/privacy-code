import { type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveSelfInvocation,
  selfInvocationArgs,
  type SelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import { ollamaAgentEnvironment } from "../agent/environment.ts";
import { OLLAMA_DRIVER_KIND, OllamaSettings } from "../settings.ts";

/** The server subcommand that runs the agent in `agent.ts`; `binMain.ts` dispatches it. */
const OLLAMA_AGENT_SUBCOMMAND = "__ollama-agent";

const DEFAULT_OLLAMA_SETTINGS = Schema.decodeSync(OllamaSettings)({});

const OllamaProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/**
 * The agent is Privacy Code's own, and its prompt errors are written for the user ("Could not
 * reach Ollama at …"). Show them instead of the generic failure text.
 */
export function ollamaPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

export type OllamaAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

const makeOllamaRuntime = Effect.fn("makeOllamaRuntime")(function* (
  { runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterV2RuntimeInput,
  selfInvocation: SelfInvocation,
  environment: NodeJS.ProcessEnv,
) {
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      spawn: {
        command: selfInvocation.command,
        args: [...selfInvocationArgs(selfInvocation, [OLLAMA_AGENT_SUBCOMMAND])],
        cwd: input.cwd,
        env: { ...environment, ...processEnvironment },
      },
      // The agent answers a cancel by ending the prompt as cancelled.
      cancelBehavior: "wait-for-prompt",
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

export const OllamaAdapterV2Driver: ProviderAdapterDriver<
  OllamaSettings,
  OllamaAdapterV2DriverEnv
> = {
  driverKind: OLLAMA_DRIVER_KIND,
  configSchema: OllamaSettings,
  defaultConfig: (): OllamaSettings => DEFAULT_OLLAMA_SETTINGS,
  create: Effect.fn("OllamaAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<OllamaSettings>) {
      const host = yield* ProviderHost.ProviderHost;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      const environment = {
        ...(yield* mergeProviderInstanceEnvironment(
          input.environment,
          yield* HostProcess.Environment,
        )),
        ...ollamaAgentEnvironment(
          input.config,
          path.join(host.paths.stateDir, "ollama-sessions", input.instanceId),
        ),
      };
      return yield* makeAcpAdapterV2({
        instanceId: input.instanceId,
        flavor: {
          driver: OLLAMA_DRIVER_KIND,
          runtimeHarness: "Ollama",
          capabilities: OllamaProviderCapabilitiesV2,
          // T3's MCP endpoint is reached directly, and its optional tools load on demand so
          // a small context window is not filled with tool descriptions.
          mcpOverHttp: true,
          deferMcpTools: true,
          makeRuntime: (runtimeInput) =>
            makeOllamaRuntime(runtimeInput, selfInvocation, environment),
          promptFailure: ollamaPromptFailure,
        },
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: OLLAMA_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: OLLAMA_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create the Ollama ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
