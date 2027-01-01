import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const USAGE_PROBE_TIMEOUT = "20 seconds";
const PROBE_FAILED_MESSAGE = "omp could not read usage limits.";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const THIRTY_DAYS_MS = 30 * DAY_MS;

/**
 * Human names for the provider ids omp's usage registry emits, plus the
 * common API/logins beside them. Unknown ids fall back to title case.
 */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  commandcode: "Command Code",
  zai: "Z.ai",
  google: "Gemini",
  "google-gemini-cli": "Gemini",
  "google-ai-ultra": "Google AI Ultra",
  "google-antigravity": "Antigravity",
  "antigravity-cli": "Antigravity",
  "github-copilot": "Copilot",
  "kimi-code": "Kimi",
  "minimax-code": "MiniMax",
  "minimax-code-cn": "MiniMax CN",
  "opencode-go": "OpenCode Go",
  "alibaba-token-plan": "Qwen Cloud",
  "xai-oauth": "Grok",
  xai: "Grok",
  "cline-pass": "ClinePass",
  cursor: "Cursor",
  synthetic: "Synthetic",
  umans: "Umans",
  ollama: "Ollama",
  "ollama-cloud": "Ollama Cloud",
  "charm-hyper": "Charm Hyper",
  devin: "Devin",
  "factory-droid": "Factory Droid",
  "muse-code": "Muse Code",
};

function providerDisplayName(provider: string): string {
  const known = PROVIDER_NAMES[provider];
  if (known !== undefined) return known;
  const words = provider
    .split(/[-_\s]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  if (words.length === 0) return provider;
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

const OmpLimitWindow = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  durationMs: Schema.optional(Schema.NullOr(Schema.Finite)),
  resetsAt: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const OmpLimitAmount = Schema.Struct({
  usedFraction: Schema.optional(Schema.NullOr(Schema.Finite)),
  unit: Schema.optional(Schema.NullOr(Schema.String)),
});

const OmpLimit = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(OmpLimitWindow)),
  amount: Schema.optional(Schema.NullOr(OmpLimitAmount)),
});

const OmpUsageReport = Schema.Struct({
  provider: Schema.String,
  limits: Schema.Array(Schema.Unknown),
  metadata: Schema.optional(Schema.Unknown),
});

const OmpUsageOutput = Schema.Struct({
  reports: Schema.Array(Schema.Unknown),
});

const decodeOmpUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(OmpUsageOutput));
const decodeOmpUsageReport = Schema.decodeUnknownOption(OmpUsageReport);
const decodeOmpLimit = Schema.decodeUnknownOption(OmpLimit);

const nonEmptyString = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const readMetadataString = (metadata: unknown, key: string): string | undefined => {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" ? nonEmptyString(value) : undefined;
};

/** Stable, non-reversible account token; never exposes an email or raw account id. */
function accountToken(identity: string): string {
  let first = 0xcbf29ce484222325n;
  let second = 0x84222325cbf29ce4n;
  for (const character of identity) {
    const code = BigInt(character.codePointAt(0) ?? 0);
    first = ((first ^ code) * 0x100000001b3n) & 0xffffffffffffffffn;
    second = ((second ^ code) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `${first.toString(16).padStart(16, "0")}${second.toString(16).padStart(16, "0")}`.slice(
    0,
    12,
  );
}

function reportIdentity(provider: string, metadata: unknown, index: number): string {
  const parts = ["credentialId", "accountId", "email", "orgId", "projectId"]
    .map((key) => readMetadataString(metadata, key))
    .filter((value): value is string => value !== undefined);
  // Two credentials may share an email but belong to different orgs; include every
  // present field so the token is stable yet distinguishes them.
  return parts.length > 0 ? `${provider}\0${parts.join("\0")}` : `${provider}\0index:${index}`;
}

function windowKind(
  limitId: string | undefined,
  durationMs: number | undefined,
): ServerProviderUsageWindow["kind"] {
  if (durationMs !== undefined) {
    if (Math.abs(durationMs - FIVE_HOURS_MS) <= FIVE_HOURS_MS * 0.2) return "session";
    if (Math.abs(durationMs - SEVEN_DAYS_MS) <= SEVEN_DAYS_MS * 0.1) return "weekly";
    if (Math.abs(durationMs - THIRTY_DAYS_MS) <= THIRTY_DAYS_MS * 0.25) return "monthly";
  }
  const suffix = limitId?.split(":").at(-1)?.toLowerCase();
  if (suffix === "5h") return "session";
  if (suffix === "7d") return "weekly";
  if (suffix === "30d" || suffix === "monthly" || suffix === "1m") return "monthly";
  return "other";
}

function windowName(
  kind: ServerProviderUsageWindow["kind"],
  windowLabel: string | undefined,
  limitLabel: string | undefined,
): string {
  if (kind === "session") return "5-hour";
  if (kind === "weekly") return "weekly";
  if (kind === "monthly") return "monthly";
  return windowLabel ?? limitLabel ?? "limit";
}

function resetsAtIso(resetsAt: number | null | undefined): string | undefined {
  if (resetsAt === null || resetsAt === undefined || !Number.isFinite(resetsAt)) return undefined;
  return Option.match(DateTime.make(resetsAt), {
    onNone: () => undefined,
    onSome: DateTime.formatIso,
  });
}

function windowDurationMins(durationMs: number | null | undefined): number | undefined {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return undefined;
  }
  if (durationMs < 0) return undefined;
  return Math.round(durationMs / 60_000);
}

interface ParsedReport {
  readonly provider: string;
  readonly token: string;
  readonly limits: ReadonlyArray<typeof OmpLimit.Type>;
}

function parseReport(provider: string, token: string, rawLimits: ReadonlyArray<unknown>) {
  const limits = rawLimits.flatMap((rawLimit) => {
    const limit = Option.getOrUndefined(decodeOmpLimit(rawLimit));
    return limit === undefined ? [] : [limit];
  });
  return { provider, token, limits } satisfies ParsedReport;
}

function windowsForReports(
  reports: ReadonlyArray<ParsedReport>,
): ReadonlyArray<ServerProviderUsageWindow> {
  const groups = new Map<string, ParsedReport[]>();
  for (const report of reports) {
    const group = groups.get(report.provider);
    if (group) group.push(report);
    else groups.set(report.provider, [report]);
  }

  const windows: ServerProviderUsageWindow[] = [];
  const usedIds = new Set<string>();
  for (const [provider, group] of groups) {
    const ordered = [...group].sort((left, right) => left.token.localeCompare(right.token));
    const numbered = ordered.length > 1;
    const service = providerDisplayName(provider);
    for (const [index, report] of ordered.entries()) {
      const accountNumber = index + 1;
      for (const limit of report.limits) {
        const usedFraction = limit.amount?.usedFraction;
        if (usedFraction === null || usedFraction === undefined) continue;
        if (!Number.isFinite(usedFraction)) continue;
        const limitId = nonEmptyString(limit.id);
        const kind = windowKind(limitId, limit.window?.durationMs ?? undefined);
        const name = windowName(
          kind,
          nonEmptyString(limit.window?.label),
          nonEmptyString(limit.label),
        );
        const baseLabel = `${service} ${name}`;
        const label = numbered ? `${baseLabel} (${accountNumber})` : baseLabel;
        const baseId = limitId
          ? limitId.startsWith(`${provider}:`)
            ? limitId
            : `${provider}:${limitId}`
          : `${provider}:${nonEmptyString(limit.window?.id) ?? kind}`;
        const baseWindowId = numbered ? `${baseId}:${report.token}` : baseId;
        let id = baseWindowId;
        let duplicate = 2;
        while (usedIds.has(id)) {
          id = `${baseWindowId}:${duplicate}`;
          duplicate += 1;
        }
        usedIds.add(id);
        const durationMins = windowDurationMins(limit.window?.durationMs);
        const resetsAt = resetsAtIso(limit.window?.resetsAt);
        windows.push({
          id,
          kind,
          label,
          usedPercent: clampPercent(Math.round(usedFraction * 1_000_000) / 10_000),
          ...(resetsAt ? { resetsAt } : {}),
          ...(durationMins !== undefined ? { windowDurationMins: durationMins } : {}),
        });
      }
    }
  }
  return windows;
}

function jsonPayload(stdout: string): string | undefined {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  return stdout.slice(start, end + 1);
}

export const readOmpUsageLimits = Effect.fn("readOmpUsageLimits")(function* (input: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.fn.Return<ServerProviderUsageLimits, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const failed = () =>
    makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: PROBE_FAILED_MESSAGE,
    });
  const unsupported = () => makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });

  const probeEnvironment = providerProbeEnvironment(input.environment);
  const command = ChildProcess.make(input.binaryPath, ["usage", "--json"], {
    env: probeEnvironment,
  });
  const result = yield* spawnAndCollect(input.binaryPath, command).pipe(
    Effect.timeoutOption(USAGE_PROBE_TIMEOUT),
    Effect.result,
  );
  if (Result.isFailure(result) || Option.isNone(result.success)) return failed();
  const output = result.success.value;
  if (output.code !== 0) return failed();

  const payload = jsonPayload(output.stdout);
  if (payload === undefined) return failed();
  const decoded = Option.getOrUndefined(decodeOmpUsageOutput(payload));
  if (decoded === undefined) return failed();

  const reports: ParsedReport[] = [];
  for (const [index, rawReport] of decoded.reports.entries()) {
    const report = Option.getOrUndefined(decodeOmpUsageReport(rawReport));
    if (report === undefined) continue;
    const provider = nonEmptyString(report.provider);
    if (provider === undefined) continue;
    const token = accountToken(reportIdentity(provider, report.metadata, index));
    reports.push(parseReport(provider, token, report.limits));
  }

  const windows = windowsForReports(reports);
  return windows.length > 0 ? makeUsageLimits({ checkedAt, windows }) : unsupported();
});
