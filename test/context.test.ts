import { describe, expect, it } from "vitest";
import { buildPromptParts } from "../src/stream/context.js";

describe("Pi context translation", () => {
	it("preserves system prompt and consecutive user context", () => {
		const parts = buildPromptParts({ systemPrompt: "SYSTEM", tools: [], messages: [
			{ role: "user", content: "FIRST", timestamp: 1 },
			{ role: "user", content: "SECOND", timestamp: 2 },
		] }, true);
		const text = JSON.stringify(parts.prompt);
		expect(text).toContain("SYSTEM");
		expect(text).toContain("FIRST");
		expect(text).toContain("SECOND");
	});
	it("forwards image blocks", () => {
		const parts = buildPromptParts({ systemPrompt: "", tools: [], messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "AA==", mimeType: "image/png" }], timestamp: 1 }] }, true);
		expect(parts.prompt.some((block) => block.type === "image")).toBe(true);
	});
	it("preserves runtime boundary and system prompt when prior history exceeds 64KB", () => {
		const big = "x".repeat(70_000);
		const parts = buildPromptParts({
			systemPrompt: "CRITICAL_SYSTEM_INSTRUCTIONS",
			tools: [],
			messages: [
				{ role: "user", content: `OLD_${big}_TAIL_MARKER`, timestamp: 1 },
				{ role: "user", content: "LATEST", timestamp: 2 },
			],
		}, true);
		const resource = parts.prompt.find((block) => block.type === "resource");
		if (!resource || resource.type !== "resource" || !("text" in resource.resource)) throw new Error("missing reconstruction");
		const text = resource.resource.text;
		expect(text.length).toBeLessThanOrEqual(64_000);
		expect(text).toContain("# Runtime boundary");
		expect(text).toContain("CRITICAL_SYSTEM_INSTRUCTIONS");
		expect(text).toContain("[truncated older context]");
		expect(text).toContain("TAIL_MARKER");
	});
});
