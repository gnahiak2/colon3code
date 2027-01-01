import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readOmpUsageLimits } from "./usageLimits.ts";

interface FakeRun {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}

function fakeSpawner(run: FakeRun, calls?: Array<ReadonlyArray<unknown>>) {
  return ChildProcessSpawner.make((command) => {
    if (calls !== undefined && ChildProcess.isStandardCommand(command)) {
      calls.push(command.args);
    }
    const code = run.code ?? 0;
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(code),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(run.stdout ?? "")),
        stderr: Stream.encodeText(Stream.make(run.stderr ?? "")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

const read = (run: FakeRun, calls?: Array<ReadonlyArray<unknown>>) =>
  readOmpUsageLimits({
    binaryPath: "omp",
    environment: { PATH: "/usr/bin" },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner(run, calls)));

const json = (reports: ReadonlyArray<unknown>) => JSON.stringify({ generatedAt: 1, reports });

const FIVE_HOURS_MS = 18_000_000;
const SEVEN_DAYS_MS = 604_800_000;

describe("omp usage limits", () => {
  it.effect("maps Claude, Command Code and ChatGPT windows together", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<unknown>> = [];
      const limits = yield* read(
        {
          stdout: json([
            {
              provider: "anthropic",
              metadata: { email: "claude@example.com", credentialId: "claude-cred" },
              limits: [
                {
                  id: "anthropic:5h",
                  label: "Claude 5 Hour",
                  status: "ok",
                  window: {
                    id: "5h",
                    label: "5 Hour",
                    durationMs: FIVE_HOURS_MS,
                    resetsAt: 1798380000000,
                  },
                  amount: { usedFraction: 0.09, unit: "percent" },
                },
                {
                  id: "anthropic:7d",
                  label: "Claude 7 Day",
                  status: "ok",
                  window: {
                    id: "7d",
                    label: "7 Day",
                    durationMs: SEVEN_DAYS_MS,
                    resetsAt: 1798873200000,
                  },
                  amount: { usedFraction: 0.08, unit: "percent" },
                },
              ],
            },
            {
              provider: "commandcode",
              metadata: { email: "cc@example.com" },
              limits: [
                {
                  id: "commandcode:5h",
                  label: "5-hour limit",
                  status: "ok",
                  window: { id: "5h", label: "5-hour", durationMs: FIVE_HOURS_MS },
                  amount: { usedFraction: 0, unit: "credits" },
                },
                {
                  id: "commandcode:7d",
                  label: "Weekly limit",
                  status: "ok",
                  window: {
                    id: "7d",
                    label: "Weekly",
                    durationMs: SEVEN_DAYS_MS,
                    resetsAt: 1798775013476,
                  },
                  amount: { usedFraction: 0.032465226771428574, unit: "credits" },
                },
                {
                  id: "commandcode:balance",
                  label: "Credit balance",
                  status: null,
                  window: null,
                  amount: { remaining: 0.06659206, unit: "credits" },
                },
              ],
            },
            {
              provider: "openai-codex",
              metadata: { email: "gpt@example.com" },
              limits: [
                {
                  id: "openai-codex:7d",
                  label: "ChatGPT weekly",
                  status: "ok",
                  window: { id: "7d", label: "Weekly", durationMs: SEVEN_DAYS_MS },
                  amount: { usedFraction: 0.42, unit: "percent" },
                },
              ],
            },
          ]),
        },
        calls,
      );

      expect(calls).toEqual([["usage", "--json"]]);
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows.map((window) => [window.id, window.kind, window.label])).toEqual([
        ["anthropic:5h", "session", "Claude 5-hour"],
        ["commandcode:5h", "session", "Command Code 5-hour"],
        ["anthropic:7d", "weekly", "Claude weekly"],
        ["commandcode:7d", "weekly", "Command Code weekly"],
        ["openai-codex:7d", "weekly", "ChatGPT weekly"],
      ]);
      expect(limits.windows.map((window) => window.usedPercent)).toEqual([9, 0, 8, 3.2465, 42]);
      expect(limits.windows[0]?.resetsAt).toBe("2026-12-27T14:00:00.000Z");
      expect(limits.windows[0]?.windowDurationMins).toBe(300);
      expect(limits.windows[1]?.resetsAt).toBeUndefined();
      expect(limits.windows[3]?.windowDurationMins).toBe(10_080);
      expect(limits.windows[4]?.resetsAt).toBeUndefined();
      expect(limits.windows.map((window) => window.id)).not.toContain("commandcode:balance");
    }),
  );

  it.effect("omits resetsAt when omp reports none", () =>
    Effect.gen(function* () {
      const limits = yield* read({
        stdout: json([
          {
            provider: "anthropic",
            limits: [
              {
                id: "anthropic:5h",
                window: { id: "5h", durationMs: FIVE_HOURS_MS },
                amount: { usedFraction: 0.5, unit: "percent" },
              },
            ],
          },
        ]),
      });
      expect(limits.windows).toHaveLength(1);
      expect(limits.windows[0]?.resetsAt).toBeUndefined();
      expect(limits.windows[0]?.usedPercent).toBe(50);
    }),
  );

  it.effect("skips limits without a usedFraction and reports unsupported when none remain", () =>
    Effect.gen(function* () {
      const withFraction = yield* read({
        stdout: json([
          {
            provider: "commandcode",
            limits: [
              {
                id: "commandcode:balance",
                window: null,
                amount: { remaining: 12, unit: "credits" },
              },
              {
                id: "commandcode:7d",
                window: { id: "7d", durationMs: SEVEN_DAYS_MS },
                amount: { usedFraction: 0.25, unit: "credits" },
              },
              {
                id: "commandcode:5h",
                window: { id: "5h", durationMs: FIVE_HOURS_MS },
                amount: { unit: "credits" },
              },
            ],
          },
        ]),
      });
      expect(withFraction.windows.map((window) => window.id)).toEqual(["commandcode:7d"]);

      const onlyBalance = yield* read({
        stdout: json([
          {
            provider: "commandcode",
            limits: [
              {
                id: "commandcode:balance",
                window: null,
                amount: { remaining: 12, unit: "credits" },
              },
            ],
          },
        ]),
      });
      expect(onlyBalance.windows).toEqual([]);
      expect(onlyBalance.unavailable?.reason).toBe("unsupported");
    }),
  );

  it.effect("keeps unique, stable ids and numbered labels for two accounts of one provider", () =>
    Effect.gen(function* () {
      const account = (email: string, credentialId: string, usedFraction: number) => ({
        provider: "anthropic",
        metadata: { email, credentialId },
        limits: [
          {
            id: "anthropic:5h",
            window: { id: "5h", durationMs: FIVE_HOURS_MS },
            amount: { usedFraction, unit: "percent" },
          },
        ],
      });
      const first = account("first.person@example.com", "credential-aaa", 0.1);
      const second = account("second.person@example.com", "credential-bbb", 0.2);

      const forward = yield* read({ stdout: json([first, second]) });
      const reversed = yield* read({ stdout: json([second, first]) });

      expect(forward.windows).toHaveLength(2);
      const ids = forward.windows.map((window) => window.id);
      expect(new Set(ids).size).toBe(2);
      expect(forward.windows).toEqual(reversed.windows);
      expect(new Set(forward.windows.map((window) => window.label))).toEqual(
        new Set(["Claude 5-hour (1)", "Claude 5-hour (2)"]),
      );
      const serialized = JSON.stringify(forward);
      expect(serialized).not.toContain("first.person@example.com");
      expect(serialized).not.toContain("second.person@example.com");
      expect(serialized).not.toContain("credential-aaa");
      expect(serialized).not.toContain("credential-bbb");
    }),
  );

  it.effect("keeps valid reports when another report or limit is malformed", () =>
    Effect.gen(function* () {
      const limits = yield* read({
        stdout: json([
          { provider: "broken-without-limits" },
          42,
          { provider: "broken-limits", limits: "not-an-array" },
          {
            provider: "anthropic",
            limits: [
              null,
              { id: "anthropic:5h", amount: { usedFraction: "not-a-number" } },
              {
                id: "anthropic:7d",
                window: { id: "7d", durationMs: SEVEN_DAYS_MS },
                amount: { usedFraction: 0.3, unit: "percent" },
              },
            ],
          },
        ]),
      });
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows.map((window) => window.id)).toEqual(["anthropic:7d"]);
    }),
  );

  it.effect(
    "reports probeFailed for a failed command or unreadable JSON without leaking output",
    () =>
      Effect.gen(function* () {
        const failed = yield* read({
          code: 1,
          stderr: "account secret.person@example.com credential-secret failed",
        });
        expect(failed.windows).toEqual([]);
        expect(failed.unavailable).toEqual({
          reason: "probeFailed",
          message: "omp could not read usage limits.",
        });
        expect(JSON.stringify(failed)).not.toContain("secret.person@example.com");
        expect(JSON.stringify(failed)).not.toContain("credential-secret");

        const badJson = yield* read({ stdout: "not json at all" });
        expect(badJson.unavailable?.reason).toBe("probeFailed");

        const badShape = yield* read({ stdout: JSON.stringify({ reports: "nope" }) });
        expect(badShape.unavailable?.reason).toBe("probeFailed");
      }),
  );

  it.effect("reports unsupported when no accounts are signed in", () =>
    Effect.gen(function* () {
      const limits = yield* read({ stdout: json([]) });
      expect(limits.windows).toEqual([]);
      expect(limits.unavailable?.reason).toBe("unsupported");
    }),
  );
});
