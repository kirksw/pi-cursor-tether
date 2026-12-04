import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { GrokAcpConnection } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import type { PermissionMode } from "../src/config.js";
import { INTERACTION_RESULT_KIND, PERMISSION_TOOL_NAME, type Backend } from "../src/constants.js";
import { GrokRuntime } from "../src/runtime.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-grok.mjs", import.meta.url));
const model: Model<"grok-tether"> = { id: "test-model", name: "Test", api: "grok-tether", provider: "grok-tether", baseUrl: "", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 65_536 };
const echoTool: Tool = { name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) };
const user = (text: string, timestamp = Date.now()) => ({ role: "user" as const, content: text, timestamp });

function make(
	store = new AcpSessionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "grok-runtime-")), "sessions.json")),
	scenario = "normal",
	options: { piTools?: boolean; permissions?: PermissionMode; backend?: Backend; env?: NodeJS.ProcessEnv } = {},
) {
	return new GrokRuntime(
		{ permissions: options.permissions ?? "prompt", piTools: options.piTools ?? false },
		(connOptions) => new GrokAcpConnection({ ...connOptions, command: process.execPath, args: [fixture, scenario], ...(options.env ? { env: options.env } : {}), operationTimeoutMs: 3_000, initializeTimeoutMs: 3_000 }),
		store,
		options.backend ?? "grok",
	);
}
async function finish(runtime: GrokRuntime, context: Context, sessionId?: string, selectedModel: Model<Api> = model, signal?: AbortSignal, apiKey?: string) {
	const writer = runtime.stream(selectedModel, context, { ...(sessionId ? { sessionId } : {}), reasoning: "low", ...(signal ? { signal } : {}), ...(apiKey ? { apiKey } : {}) });
	for await (const _event of writer.stream) { /* drain */ }
	return writer.message;
}
function visible(message: { content: Array<{ type: string; text?: string }> }): string { return message.content.filter((item) => item.type === "text").map((item) => item.text).join(""); }

describe("Grok runtime", () => {
	it("discovers every session model after authentication, not just initialization models", async () => {
		const runtime = make();
		try {
			await expect(runtime.checkAuth()).resolves.toBe(true);
			const models = await runtime.discoverModels();
			expect(models.map(({ id }) => id)).toEqual(["grok-4.6", "test-model"]);
		} finally { await runtime.close(); }
	});

	it("reports missing credentials without publishing a preview catalog", async () => {
		const runtime = make(undefined, "signed-out");
		try {
			await expect(runtime.checkAuth()).resolves.toBe(false);
			await expect(runtime.discoverModels()).rejects.toThrow("Run /grok-login");
		} finally { await runtime.close(); }
	});
	it("streams thought and text with dynamic configuration", async () => {
		const runtime = make();
		try {
			const message = await finish(runtime, { systemPrompt: "system", messages: [user("hello")], tools: [] });
			expect(visible(message)).toBe("Hello");
			expect(message.content.some((item) => item.type === "thinking")).toBe(true);
			expect(message.stopReason).toBe("stop");
		} finally { await runtime.close(); }
	});


	it("brokers a standard permission through a synthetic Pi tool", async () => {
		const runtime = make();
		try {
			const firstContext: Context = { systemPrompt: "", messages: [user("permission")], tools: [] };
			const first = await finish(runtime, firstContext, "permission-session");
			const call = first.content.find((item) => item.type === "toolCall");
			expect(call).toMatchObject({ type: "toolCall", name: PERMISSION_TOOL_NAME });
			if (!call || call.type !== "toolCall") throw new Error("missing call");
			const view = runtime.getInteraction(call.id);
			expect(view?.kind).toBe("permission");
			const context: Context = { systemPrompt: "", tools: [], messages: [
				...firstContext.messages, first,
				{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "allowed" }], isError: false, timestamp: Date.now(), details: { kind: INTERACTION_RESULT_KIND, requestId: call.id, response: { outcome: { outcome: "selected", optionId: "allow-once" } } } },
			] };
			const second = await finish(runtime, context, "permission-session");
			expect(visible(second)).toContain('"optionId":"allow-once"');
		} finally { await runtime.close(); }
	});

	it("fails closed on a forged permission option", async () => {
		const runtime = make();
		try {
			const base: Context = { systemPrompt: "", messages: [user("permission")], tools: [] };
			const first = await finish(runtime, base, "forged-permission-session");
			const call = first.content.find((item) => item.type === "toolCall");
			if (!call || call.type !== "toolCall") throw new Error("missing call");
			const context: Context = { systemPrompt: "", tools: [], messages: [...base.messages, first, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "forged" }], isError: false, timestamp: Date.now(), details: { kind: INTERACTION_RESULT_KIND, requestId: call.id, response: { outcome: { outcome: "selected", optionId: "not-advertised" } } } }] };
			const second = await finish(runtime, context, "forged-permission-session");
			expect(visible(second)).toContain('{"outcome":{"outcome":"cancelled"}}');
		} finally { await runtime.close(); }
	});



	it("suppresses replay when loading a completed session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-replay-"));
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const firstRuntime = make(store);
		const firstContext: Context = { systemPrompt: "", messages: [user("first", 1)], tools: [] };
		const first = await finish(firstRuntime, firstContext, "saved-session");
		await firstRuntime.close();
		const secondRuntime = make(store);
		try {
			const second = await finish(secondRuntime, { systemPrompt: "", tools: [], messages: [...firstContext.messages, first, user("second", 2)] }, "saved-session");
			expect(visible(second)).toBe("Hello");
			expect(visible(second)).not.toContain("REPLAY_MUST_NOT_APPEAR");
		} finally { await secondRuntime.close(); fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("updates currentModelId on session/set_model and restores default model cleanly", async () => {
		const runtime = make(undefined, "model-only");
		const modelA = { ...model, id: "grok-4.6" };
		const modelB = { ...model, id: "test-model" };
		const defaultModel = { ...model, id: "default" };
		try {
			const u1 = user("one", 1);
			const m1 = await finish(runtime, { systemPrompt: "", tools: [], messages: [u1] }, "model-switch", modelB);
			expect(visible(m1)).toBe("model=test-model;calls=test-model");
			const u2 = user("two", 2);
			const m2 = await finish(runtime, { systemPrompt: "", tools: [], messages: [u1, m1, u2] }, "model-switch", modelB);
			expect(visible(m2)).toBe("model=test-model;calls=test-model");
			const u3 = user("three", 3);
			const m3 = await finish(runtime, { systemPrompt: "", tools: [], messages: [u1, m1, u2, m2, u3] }, "model-switch", modelA);
			expect(visible(m3)).toBe("model=grok-4.6;calls=test-model,grok-4.6");
			const u4 = user("four", 4);
			const m4 = await finish(runtime, { systemPrompt: "", tools: [], messages: [u1, m1, u2, m2, u3, m3, u4] }, "model-switch", modelB);
			expect(visible(m4)).toBe("model=test-model;calls=test-model,grok-4.6,test-model");
			const u5 = user("five", 5);
			const m5 = await finish(runtime, { systemPrompt: "", tools: [], messages: [u1, m1, u2, m2, u3, m3, u4, m4, u5] }, "model-switch", defaultModel);
			expect(visible(m5)).toBe("model=grok-4.6;calls=test-model,grok-4.6,test-model,grok-4.6");
		} finally { await runtime.close(); }
	});

	it("resolves both a pending Pi tool and a permission request batched in the same turn", async () => {
		const runtime = make(undefined, "tool-and-permission", { piTools: true });
		try {
			const base: Context = { systemPrompt: "", tools: [echoTool], messages: [user("both", 1)] };
			const first = await finish(runtime, base, "batch-session");
			const toolCall = first.content.find((item) => item.type === "toolCall" && item.name === "echo");
			const permCall = first.content.find((item) => item.type === "toolCall" && item.name === PERMISSION_TOOL_NAME);
			if (!toolCall || toolCall.type !== "toolCall" || !permCall || permCall.type !== "toolCall") {
				throw new Error("expected both echo toolCall and permission toolCall");
			}
			const second = await finish(runtime, {
				systemPrompt: "", tools: [echoTool],
				messages: [
					...base.messages, first,
					{ role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, content: [{ type: "text", text: "echoed-ok" }], isError: false, timestamp: 2 },
					{ role: "toolResult", toolCallId: permCall.id, toolName: permCall.name, content: [{ type: "text", text: "allowed" }], isError: false, timestamp: 3, details: { kind: INTERACTION_RESULT_KIND, requestId: permCall.id, response: { outcome: { outcome: "selected", optionId: "allow-once" } } } },
				],
			}, "batch-session");
			expect(visible(second)).toContain("echoed-ok");
			expect(visible(second)).toContain('"optionId":"allow-once"');
		} finally { await runtime.close(); }
	});

	it("detaches earlier continuation abort listeners after toolUse in multi-tool turns", async () => {
		const runtime = make(undefined, "two-tools", { piTools: true });
		try {
			const base: Context = { systemPrompt: "", tools: [echoTool], messages: [user("two", 1)] };
			const turn1 = await finish(runtime, base, "multi-tool-session");
			const call1 = turn1.content.find((item) => item.type === "toolCall");
			if (!call1 || call1.type !== "toolCall") throw new Error("missing first tool call");

			const turn2Abort = new AbortController();
			const messages2: Context["messages"] = [
				...base.messages, turn1,
				{ role: "toolResult", toolCallId: call1.id, toolName: call1.name, content: [{ type: "text", text: "one" }], isError: false, timestamp: 2 },
			];
			const turn2 = await finish(runtime, { systemPrompt: "", tools: [echoTool], messages: messages2 }, "multi-tool-session", model, turn2Abort.signal);
			const call2 = turn2.content.find((item) => item.type === "toolCall");
			if (!call2 || call2.type !== "toolCall") throw new Error("missing second tool call");

			// Aborting turn 2's signal after turn 2 ended with toolUse must NOT abort turn 3.
			turn2Abort.abort();
			const turn3 = await finish(runtime, {
				systemPrompt: "", tools: [echoTool],
				messages: [
					...messages2, turn2,
					{ role: "toolResult", toolCallId: call2.id, toolName: call2.name, content: [{ type: "text", text: "two" }], isError: false, timestamp: 3 },
				],
			}, "multi-tool-session");
			expect(turn3.stopReason).toBe("stop");
			expect(visible(turn3)).toBe("one+two");
		} finally { await runtime.close(); }
	});

	it("enforces Cursor Ask mode only under prompt policy and honors auto-review", async () => {
		const cursorModel = { ...model, api: "cursor-tether" as const, provider: "cursor-tether" };
		const promptRuntime = make(undefined, "cursor-mode", { backend: "cursor", permissions: "prompt" });
		const autoRuntime = make(undefined, "cursor-mode", { backend: "cursor", permissions: "auto-review" });
		try {
			const promptMsg = await finish(promptRuntime, { systemPrompt: "", tools: [], messages: [user("hi")] }, undefined, cursorModel, undefined, "test-key");
			expect(visible(promptMsg)).toBe("mode=ask");
			const autoMsg = await finish(autoRuntime, { systemPrompt: "", tools: [], messages: [user("hi")] }, undefined, cursorModel, undefined, "test-key");
			expect(visible(autoMsg)).toBe("mode=agent");
		} finally {
			await promptRuntime.close();
			await autoRuntime.close();
		}
	});

	it("routes native ACP tool calls, plans, and mode updates to activitySink instead of thinking blocks", async () => {
		const runtime = make(undefined, "native-tools");
		const updates: string[] = [];
		const completed: Array<{ id: string; status: string; output?: string }> = [];
		const plans: number[] = [];
		const modes: string[] = [];
		let turnEnded = 0;
		runtime.setActivitySink({
			onToolUpdate: (tool) => updates.push(`${tool.toolCallId}:${tool.status}`),
			onToolComplete: (tool) => completed.push({ id: tool.toolCallId, status: tool.status, ...(tool.output ? { output: tool.output } : {}) }),
			onPlan: (plan) => plans.push(plan.entries.length),
			onMode: (mode) => modes.push(mode.modeId),
			onTurnEnd: () => { turnEnded += 1; },
		});
		try {
			const message = await finish(runtime, { systemPrompt: "", tools: [], messages: [user("inspect")] });
			expect(visible(message)).toBe("Done inspecting.");
			expect(message.content.some((block) => block.type === "thinking")).toBe(false);
			expect(updates).toEqual(["native-1:in_progress"]);
			expect(completed).toEqual([{ id: "native-1", status: "completed", output: "export const x = 1;" }]);
			expect(plans).toEqual([1]);
			expect(modes).toEqual(["ask"]);
			expect(turnEnded).toBe(1);
		} finally { await runtime.close(); }
	});
});
