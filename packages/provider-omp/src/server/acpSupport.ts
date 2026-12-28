import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import type { OmpSettings } from "../settings.ts";

export type OmpApprovalMode = "always-ask" | "write" | "yolo";

/**
 * omp takes its approval mode only at launch, and T3 replaces the process when a thread's
 * runtime mode changes. An explicit approval or sandbox policy has no omp equivalent, so it asks.
 */
export function ompApprovalMode(
  policy: Pick<ProviderAdapterRuntimePolicy, "runtimeMode" | "approvalPolicy" | "sandboxPolicy">,
): OmpApprovalMode {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) {
    return "always-ask";
  }
  if (policy.runtimeMode === "full-access") return "yolo";
  if (policy.runtimeMode === "auto-accept-edits") return "write";
  return "always-ask";
}

export function buildOmpAcpSpawnInput(input: {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly approvalMode: OmpApprovalMode;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.binaryPath || "omp",
    args: ["acp", "--approval-mode", input.approvalMode],
    cwd: input.cwd,
    env: input.environment,
  };
}

export interface OmpAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: Pick<OmpSettings, "binaryPath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly approvalMode: OmpApprovalMode;
}

export const makeOmpAcpRuntime = Effect.fn("OmpAcpSupport.makeOmpAcpRuntime")(function* (
  input: OmpAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, approvalMode, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildOmpAcpSpawnInput({
        binaryPath: settings.binaryPath,
        cwd: input.cwd,
        environment,
        approvalMode,
      }),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
