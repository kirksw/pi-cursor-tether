import { describe, expect, it } from "vitest";
import { cursorModelChoice, parseGrokModels, parseModelRecords, resolveReasoningConfig } from "../src/models.js";

describe("Grok model projection", () => {
	it("reads the catalog and reasoning metadata advertised by Grok Build", () => {
		const [item] = parseGrokModels({ _meta: { modelState: { availableModels: [{ modelId: "grok-4.6", name: "Grok 4.6", _meta: {
			totalContextTokens: 500_000, supportsReasoningEffort: true, reasoningEffort: "high",
			reasoningEfforts: [{ value: "low", label: "Low Effort" }, { value: "high", label: "High Effort" }],
		} }] } } });
		expect(item?.model).toMatchObject({ id: "grok-4.6", name: "Grok 4.6", reasoning: true, contextWindow: 500_000 });
		expect(resolveReasoningConfig(item!.configOptions, "low")).toEqual([{ id: "reasoning_effort", value: "low" }]);
	});
	it("projects base models and dynamic reasoning/context", () => {
		const definitions = parseModelRecords({ models: [{ value: "gpt-test", name: "GPT Test", configOptions: [
			{ id: "context", name: "Context", category: "model_config", type: "select", currentValue: "200k", options: [{ value: "200k", name: "200k" }, { value: "1m", name: "1m" }] },
			{ id: "reasoning", name: "Reasoning", category: "thought_level", type: "select", currentValue: "medium", options: ["none", "low", "medium", "high", "extra-high"].map((value) => ({ value, name: value })) },
		] }] });
		expect(definitions).toHaveLength(1);
		expect(definitions[0]!.model).toMatchObject({ id: "gpt-test", reasoning: true, contextWindow: 1_000_000 });
		expect(definitions[0]!.model.thinkingLevelMap?.xhigh).toBe("xhigh");
		expect(resolveReasoningConfig(definitions[0]!.configOptions, "xhigh")).toEqual([{ id: "reasoning", value: "extra-high" }]);
		expect(resolveReasoningConfig(definitions[0]!.configOptions, undefined)).toEqual([{ id: "reasoning", value: "none" }]);
	});

	it("accepts modelId compatibility fields and rejects malformed ids", () => {
		expect(parseModelRecords({ models: [{ modelId: "ok", name: "OK" }, { value: "bad\n", name: "bad" }] }).map((item) => item.id)).toEqual(["ok"]);
	});

	it("preserves Cursor's current parameterized variant when selecting its base model", () => {
		const option = {
			id: "model", name: "Model", category: "model" as const, type: "select" as const,
			currentValue: "claude-sonnet[thinking=high]",
			options: [
				{ value: "claude-sonnet[thinking=low]", name: "Sonnet Low" },
				{ value: "claude-sonnet[thinking=high]", name: "Sonnet High" },
			],
		};
		expect(cursorModelChoice(option, "claude-sonnet")).toBe("claude-sonnet[thinking=high]");
	});
});
