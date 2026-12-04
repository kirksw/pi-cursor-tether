import type { RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadModelCache, saveModelCache } from "../src/acp/model-cache.js";
import { backendVersion } from "../src/acp/process.js";
import { parseModelRecords } from "../src/models.js";
import { GrokRuntime } from "../src/runtime.js";
import grokAcpExtension from "../extensions/index.js";

vi.mock("../src/acp/model-cache.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../src/acp/model-cache.js")>(),
	loadModelCache: vi.fn(), saveModelCache: vi.fn(),
}));
vi.mock("../src/acp/process.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../src/acp/process.js")>(),
	backendVersion: vi.fn((backend: string) => backend === "grok" ? "v1" : "cursor-v1"),
}));

beforeEach(() => { vi.clearAllMocks(); });

function register(commands = new Map<string, RegisteredCommand>(), providers = new Map<string, Provider>()) {
	let provider: Provider<"grok-tether"> | undefined;
	grokAcpExtension({
		registerProvider(value: Provider<"grok-tether">) { providers.set(value.id, value); if (value.id === "grok-tether") provider = value; },
		registerTool() {}, registerCommand(name: string, command: RegisteredCommand) { commands.set(name, command); }, on() {},
	} as never);
	if (!provider) throw new Error("Grok provider not registered");
	return provider;
}

describe("startup model catalog", () => {
	it("refreshes the Cursor provider without publishing its catalog to Grok", async () => {
		vi.mocked(loadModelCache).mockReturnValue(undefined);
		const commands = new Map<string, RegisteredCommand>();
		const providers = new Map<string, Provider>();
		const grok = register(commands, providers);
		const catalog = parseModelRecords({ models: [{ value: "cursor-live" }] });
		const discover = vi.spyOn(GrokRuntime.prototype, "discoverModels").mockResolvedValue(catalog);
		try {
			await commands.get("cursor-tether")!.handler("models refresh", { ui: { notify: vi.fn() } } as never);
			expect(providers.get("cursor-tether")?.getModels()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "cursor-live", api: "cursor-tether", provider: "cursor-tether" })]));
			expect(grok.getModels().map(({ id }) => id)).toEqual(["default"]);
			expect(saveModelCache).toHaveBeenCalledWith(catalog, "cursor-v1", expect.stringMatching(/cursor-tether\/catalog\.json$/u));
		} finally { discover.mockRestore(); }
	});
	it("registers auth commands and publishes models from an explicit refresh", async () => {
		const commands = new Map<string, RegisteredCommand>();
		const provider = register(commands);
		expect(commands.has("grok-login")).toBe(true);
		expect(commands.has("cursor-login")).toBe(true);
		expect(commands.has("cursor-status")).toBe(true);
		const auth = vi.spyOn(GrokRuntime.prototype, "checkAuth").mockResolvedValue(false);
		const discover = vi.spyOn(GrokRuntime.prototype, "discoverModels").mockResolvedValue(parseModelRecords({ models: [{ value: "grok-live" }] }));
		const notify = vi.fn();
		try {
			await commands.get("grok-status")!.handler("", { ui: { notify } } as never);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("/grok-login"), "warning");
			await commands.get("grok-tether")!.handler("models refresh", { ui: { notify } } as never);
			expect(provider.getModels().map(({ id }) => id)).toEqual(["default", "grok-live"]);
		} finally { auth.mockRestore(); discover.mockRestore(); }
	});
	it("registers the default model without spawning discovery on a cache miss", () => {
		const discover = vi.spyOn(GrokRuntime.prototype, "discoverModels");
		const provider = register();
		expect(loadModelCache).toHaveBeenCalledWith("v1", undefined);
		expect(provider.getModels().map((model) => model.id)).toEqual(["default"]);
		expect(discover).not.toHaveBeenCalled();
		discover.mockRestore();
	});

	it("registers cached models immediately and discovers only on a requested refresh", async () => {
		const definitions = parseModelRecords({ models: [{ value: "cached", name: "Cached" }] });
		const refreshed = parseModelRecords({ models: [{ value: "refreshed", name: "Refreshed" }] });
		vi.mocked(loadModelCache).mockReturnValue(definitions);
		const discover = vi.spyOn(GrokRuntime.prototype, "discoverModels").mockResolvedValue(refreshed);
		try {
			const provider = register();
			expect(provider.getModels().map((model) => model.id)).toEqual(["default", "cached"]);
			expect(discover).not.toHaveBeenCalled();
			const publication = vi.fn(async ({ update }: { update?: () => void }) => { update?.(); return true; });
			await provider.refreshModels?.({ allowNetwork: false, publish: publication } as never);
			expect(discover).not.toHaveBeenCalled();
			await provider.refreshModels?.({ allowNetwork: true, signal: new AbortController().signal, publish: publication } as never);
			expect(discover).toHaveBeenCalledTimes(1);
			expect(saveModelCache).toHaveBeenCalledWith(refreshed, "v1", undefined);
			expect(vi.mocked(backendVersion).mock.calls.filter(([backend]) => backend === "grok")).toHaveLength(2);
			expect(provider.getModels().map((model) => model.id)).toEqual(["default", "refreshed"]);
		} finally { discover.mockRestore(); }
	});

	it("runs doctor on empty args, prints verbose diagnostics, and resets runtime models on clear", async () => {
		const commands = new Map<string, RegisteredCommand>();
		register(commands);
		const catalog = parseModelRecords({ models: [{ value: "grok-a" }, { value: "grok-b" }] });
		const discover = vi.spyOn(GrokRuntime.prototype, "discoverModels").mockImplementation(async function (this: GrokRuntime) {
			this.setDefinitions(catalog);
			return catalog;
		});
		const snapshot = vi.spyOn(GrokRuntime.prototype, "snapshot").mockImplementation(async (verbose = false) => ({
			bindings: 1,
			config: { permissions: "prompt", piTools: true },
			models: 2,
			processes: [{
				pid: 1234, generation: 1, sessionId: "s1", modelId: "default", alive: true, restored: false,
				waitingForTools: 0, agentVersion: "1.0", mcpHttp: true, ignoredStdoutNoiseLines: 2,
				...(verbose ? { stderrTail: "warn: minor stderr line" } : {}),
			}],
		}));
		const notify = vi.fn();
		try {
			await commands.get("grok-tether")!.handler("", { ui: { notify } } as never);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Grok ACP provider"), expect.any(String));
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("noise=2"), expect.any(String));
			expect(notify).not.toHaveBeenLastCalledWith(expect.stringContaining("warn: minor stderr line"), expect.any(String));

			await commands.get("grok-tether")!.handler("doctor-verbose", { ui: { notify } } as never);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("stderr: warn: minor stderr line"), expect.any(String));

			await commands.get("grok-tether")!.handler("doctor extra", { ui: { notify } } as never);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /grok-tether"), "warning");

			snapshot.mockRestore();
			await commands.get("grok-tether")!.handler("models refresh", { ui: { notify } } as never);
			await commands.get("grok-tether")!.handler("doctor", { ui: { notify } } as never);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Models: 2;"), expect.any(String));

			await commands.get("grok-tether")!.handler("models clear", { ui: { notify } } as never);
			await commands.get("grok-tether")!.handler("doctor", { ui: { notify } } as never);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Models: 1;"), expect.any(String));
		} finally {
			discover.mockRestore();
			snapshot.mockRestore();
		}
	});
});
