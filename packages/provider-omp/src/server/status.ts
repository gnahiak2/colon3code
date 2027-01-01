import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts/server";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "@t3tools/provider-acp/server/sessionConfig";
import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";

const OMP_DRIVER_KIND = ProviderDriverKind.make("omp");
const OMP_PRESENTATION = {
  displayName: "omp",
  showInteractionModeToggle: true,
  supportedRuntimeModes: [
    "approval-required",
    "auto-accept-edits",
    "full-access",
  ] as ReadonlyArray<RuntimeMode>,
} as const;
const NO_OPTIONS = createModelCapabilities({ optionDescriptors: [] });
/** Keeps the model omp's own settings pick. */
const OMP_DEFAULT_MODEL: ServerProviderModel = {
  slug: "default",
  name: "omp default",
  isCustom: false,
  isDefault: true,
  capabilities: NO_OPTIONS,
};
const OMP_PROBE_CLIENT_INFO = { name: "colon3-code-provider-probe", version: "0.0.0" };
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const MODEL_PROBE_TIMEOUT_MS = 60_000;
const SEMVER = /\bv?(\d+\.\d+\.\d+)\b/;

const snapshot = (
  settings: OmpSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<ServerProviderModel> = [OMP_DEFAULT_MODEL],
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: OMP_DRIVER_KIND,
    presentation: OMP_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(
      listed,
      settings.customModels,
      listed[0]?.capabilities ?? NO_OPTIONS,
    ),
    probe,
  }),
  // Text generation has no omp backend; see `unsupportedTextGeneration`.
  supportsTextGeneration: false,
});

/**
 * The models an omp session offers, with "default" first. omp lists only models it has
 * credentials for, so no models means no sign-in. The thinking levels belong to the session's
 * current model; the adapter skips a level the picked model does not advertise.
 */
export function ompModelsFromConfigOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  const modelOption = findModelConfigOption(configOptions);
  const choices = modelOption?.type === "select" ? flattenSelectChoices(modelOption.options) : [];
  if (choices.length === 0) return [];
  const capabilities = createModelCapabilities({
    optionDescriptors: acpProviderOptionDescriptors({
      configOptions: (configOptions ?? []).filter(isAcpThoughtLevelOption),
      modeState: undefined,
    }),
  });
  return [
    { ...OMP_DEFAULT_MODEL, capabilities },
    ...choices.map((choice) => ({
      slug: choice.value,
      name: choice.name,
      isCustom: false,
      capabilities,
    })),
  ];
}

/** Models from one probe, keyed by binary path and CLI version so a CLI upgrade re-probes. */
export interface OmpProbedModelsEntry {
  readonly key: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/** Opens one ACP session to read its model list, then closes it. No prompt is sent. */
const probeOmpModels = Effect.fn("OmpProvider.probeOmpModels")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
) {
  const { makeOmpAcpRuntime } = yield* loadProviderModule(() => import("./acpSupport.ts"));
  const runtime = yield* makeOmpAcpRuntime({
    settings,
    environment,
    approvalMode: "always-ask",
    cwd: yield* HostProcess.WorkingDirectory,
    clientInfo: OMP_PROBE_CLIENT_INFO,
  });
  const started = yield* runtime.start();
  yield* Effect.addFinalizer(() =>
    runtime.closeSession(started.sessionId).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
  );
  return ompModelsFromConfigOptions(started.sessionSetupResult.configOptions);
}, Effect.scoped);

export const buildInitialOmpProviderSnapshot = Effect.fn(
  "OmpProvider.buildInitialOmpProviderSnapshot",
)(function* (settings: OmpSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking omp CLI availability..."
      : "omp is disabled in :3 Code settings.",
  });
});

const runOmpVersion = Effect.fn("OmpProvider.runOmpVersion")(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
) {
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

/** `omp --version` prints `omp/19.8.14`. */
export const ompVersion = (output: string): string | null => SEMVER.exec(output)?.[1] ?? null;

export const checkOmpProviderStatus = Effect.fn("checkOmpProviderStatus")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  probedModels: Ref.Ref<Option.Option<OmpProbedModelsEntry>>,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) return yield* buildInitialOmpProviderSnapshot(settings);

  const command = settings.binaryPath || "omp";
  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runOmpVersion(command, probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("omp", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? `omp CLI (\`${command}\`) is not installed or not on PATH.`
        : `Failed to run \`${command} --version\`.`,
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, ompVersion);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "omp CLI is installed but failed to run.",
    });
  }

  const cacheKey = `${command}\u0000${version ?? ""}`;
  const cached = Option.getOrUndefined(yield* Ref.get(probedModels));
  const models =
    cached?.key === cacheKey
      ? cached.models
      : yield* probeOmpModels(settings, probeEnvironment).pipe(
          Effect.timeoutOption(
            resolveProviderProbeTimeoutMs("omp", MODEL_PROBE_TIMEOUT_MS, environment),
          ),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
  // An empty list is not cached, so signing in shows up on the next check.
  if (models !== undefined && models.length > 0) {
    yield* Ref.set(probedModels, Option.some({ key: cacheKey, models }));
  }
  const auth: ServerProviderAuth =
    models === undefined
      ? { status: "unknown" }
      : models.length === 0
        ? { status: "unauthenticated" }
        : { status: "authenticated", label: "omp accounts" };
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status:
        auth.status === "authenticated"
          ? "ready"
          : auth.status === "unauthenticated"
            ? "error"
            : "warning",
      auth,
      ...(auth.status === "authenticated"
        ? {}
        : {
            message:
              auth.status === "unauthenticated"
                ? "omp has no models available. Run `omp login`."
                : "Could not read omp's models. Run `omp models` to check.",
          }),
    },
    models !== undefined && models.length > 0 ? models : undefined,
  );
});
