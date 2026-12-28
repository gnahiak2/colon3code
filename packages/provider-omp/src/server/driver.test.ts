import { assert, describe, it } from "@effect/vitest";

import { buildOmpAcpSpawnInput, ompApprovalMode } from "./acpSupport.ts";
import { ompModelsFromConfigOptions, ompVersion } from "./status.ts";

describe("OmpDriver", () => {
  it("never runs unattended unless the thread has full access", () => {
    assert.strictEqual(ompApprovalMode({ runtimeMode: "approval-required" }), "always-ask");
    assert.strictEqual(ompApprovalMode({ runtimeMode: "auto-accept-edits" }), "write");
    assert.strictEqual(ompApprovalMode({ runtimeMode: "auto" }), "always-ask");
    assert.strictEqual(ompApprovalMode({ runtimeMode: "full-access" }), "yolo");
    assert.strictEqual(
      ompApprovalMode({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
      "always-ask",
    );
  });

  it("passes the approval mode to omp acp", () => {
    assert.deepEqual(
      buildOmpAcpSpawnInput({
        binaryPath: "/opt/omp",
        cwd: "/repo",
        environment: { PATH: "/bin" },
        approvalMode: "always-ask",
      }),
      {
        command: "/opt/omp",
        args: ["acp", "--approval-mode", "always-ask"],
        cwd: "/repo",
        env: { PATH: "/bin" },
      },
    );
  });

  it("reads the version", () => {
    assert.strictEqual(ompVersion("omp/19.8.14\n"), "19.8.14");
    assert.isNull(ompVersion("no version here"));
  });

  // Shapes from session/new on omp 19.8.14.
  it("reads models and thinking levels from the session's config options", () => {
    const models = ompModelsFromConfigOptions([
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "anthropic/claude-opus-5-6",
        options: [
          { value: "anthropic/claude-opus-5-6", name: "Claude Opus 5.6" },
          { value: "commandcode/deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          { value: "low", name: "low" },
        ],
      },
    ]);
    assert.deepEqual(
      models.map((model) => model.slug),
      ["default", "anthropic/claude-opus-5-6", "commandcode/deepseek/deepseek-v4.1-flash"],
    );
    assert.deepEqual(
      models[1]?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
      ["thinking"],
    );
    assert.deepEqual(ompModelsFromConfigOptions([]), []);
  });
});
