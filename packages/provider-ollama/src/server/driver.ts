import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { HttpClient } from "effect/http";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

import { OLLAMA_DRIVER_KIND, OllamaSettings } from "../settings.ts";
import { OllamaAdapterV2Driver, type OllamaAdapterV2DriverEnv } from "./adapter.ts";
import { buildInitialOllamaProviderSnapshot, checkOllamaProviderStatus } from "./status.ts";
import { makeOllamaTextGeneration } from "./textGeneration.ts";

const decodeOllamaSettings = Schema.decodeSync(OllamaSettings);
// The agent ships inside the server, and Ollama updates itself.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: OLLAMA_DRIVER_KIND,
  packageName: null,
});

export type OllamaDriverEnv = OllamaAdapterV2DriverEnv | HttpClient.HttpClient;

export const OllamaDriver: ProviderDriver<OllamaSettings, OllamaDriverEnv> = {
  driverKind: OLLAMA_DRIVER_KIND,
  metadata: {
    displayName: "Ollama",
    supportsMultipleInstances: true,
  },
  configSchema: OllamaSettings,
  defaultConfig: (): OllamaSettings => decodeOllamaSettings({}),
  create: Effect.fn("OllamaDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    // The status check runs later, outside this effect, so it keeps these services.
    const checkServices = yield* Effect.context<
      HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
    >();
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: OLLAMA_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: OLLAMA_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies OllamaSettings;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OllamaSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialOllamaProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkOllamaProviderStatus(effectiveConfig).pipe(
        Effect.map(stampIdentity),
        Effect.provideContext(checkServices),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OLLAMA_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the Ollama provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* OllamaAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config: effectiveConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OLLAMA_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the Ollama orchestration adapter.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: OLLAMA_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: yield* makeOllamaTextGeneration(effectiveConfig),
    } satisfies ProviderInstance;
  }),
};
