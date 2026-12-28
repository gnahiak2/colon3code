import { describe, expect, it } from "vite-plus/test";

import { resolveModelBrand, type ModelBrand } from "./modelBrandLogos";

describe("resolveModelBrand", () => {
  it.each([
    ["deepseek/deepseek-v4.1-flash", "deepseek"],
    ["DeepSeek V3.2", "deepseek"],
    ["deepseek-3.2", "deepseek"],
    ["claude-sonnet-5-5", "claude"],
    ["Claude Sonnet 5.5", "claude"],
    ["anthropic/claude-opus-4-8", "claude"],
    ["openai/gpt-5.2", "openai"],
    ["GPT-5 Codex", "openai"],
    ["google/gemini-2.5-pro", "gemini"],
    ["Gemini 2.5 Pro", "gemini"],
    ["x-ai/grok-4", "grok"],
    ["moonshotai/kimi-k3", "kimi"],
    ["Kimi K3", "kimi"],
    ["qwen/qwen3-max", "qwen"],
    ["Qwen3 Coder", "qwen"],
    ["mistralai/mistral-large", "mistral"],
    ["meta-llama/llama-4-maverick", "meta"],
    ["minimax-m2.5", "minimax"],
  ] as const satisfies ReadonlyArray<readonly [string, ModelBrand]>)(
    "detects %s as %s",
    (input, brand) => {
      expect(resolveModelBrand(input)).toBe(brand);
    },
  );

  it.each(["command-code", "sonic", "unknown"])("returns null for %s", (input) => {
    expect(resolveModelBrand(input)).toBeNull();
  });

  it("returns null for missing input", () => {
    expect(resolveModelBrand(null)).toBeNull();
    expect(resolveModelBrand(undefined)).toBeNull();
    expect(resolveModelBrand("")).toBeNull();
    expect(resolveModelBrand({})).toBeNull();
  });

  it("detects the brand from object fields", () => {
    expect(resolveModelBrand({ name: "DeepSeek V3.2" })).toBe("deepseek");
    expect(resolveModelBrand({ slug: "anthropic/claude-opus-4-8" })).toBe("claude");
    expect(resolveModelBrand({ shortName: "Kimi K3" })).toBe("kimi");
    expect(resolveModelBrand({ subProvider: "meta-llama/llama-4-maverick" })).toBe("meta");
  });
});
