import {
	BorderedLoader,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import path from "node:path";

import { loginBackend } from "../src/acp/auth.js";
import { errorMessage } from "../src/acp/errors.js";
import { clearModelCache, loadModelCache, saveModelCache } from "../src/acp/model-cache.js";
import { backendVersion, cliVersion, resolveBackendCommand } from "../src/acp/process.js";
import {
	ACP_PLAN_ENTRY_TYPE,
	ACP_TOOL_ENTRY_TYPE,
	inferToolPresentation,
	type AcpPlanRecord,
	type AcpToolRecord,
} from "../src/acp/tool-activity.js";
import { configRoot, isPermissionMode, loadConfig, saveConfig, type GrokAcpConfig } from "../src/config.js";
import {
	INTERACTION_RESULT_KIND,
	PACKAGE_VERSION,
	BACKENDS,
	type Backend,
} from "../src/constants.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { createTetherProvider } from "../src/provider.js";
import { GrokRuntime, type InteractionToolResult, type InteractionView } from "../src/runtime.js";
import {
	renderAcpPlanCard,
	renderAcpToolCard,
	renderActiveActivityWidget,
	renderPermissionCall,
	renderPermissionResult,
} from "../src/ui/renderers.js";

interface SharedUiState {
	ui: ExtensionUIContext | undefined;
	cwd: string;
}

export default function grokAcpExtension(pi: ExtensionAPI): void {
	const uiState: SharedUiState = { ui: undefined, cwd: process.cwd() };
	const bindUi = (ctx: ExtensionContext) => {
		uiState.cwd = ctx.cwd || process.cwd();
		uiState.ui = ctx.hasUI ? ctx.ui : undefined;
	};
	pi.on("session_start", (_event, ctx) => bindUi(ctx));
	pi.on("agent_start", (_event, ctx) => bindUi(ctx));
	pi.on("turn_start", (_event, ctx) => bindUi(ctx));
	pi.registerEntryRenderer?.<AcpToolRecord>(ACP_TOOL_ENTRY_TYPE, (entry, options, theme) =>
		renderAcpToolCard(entry.data, options, theme, uiState.cwd),
	);
	pi.registerEntryRenderer?.<AcpPlanRecord>(ACP_PLAN_ENTRY_TYPE, (entry, options, theme) =>
		renderAcpPlanCard(entry.data, options, theme),
	);
	registerBackend(pi, "grok", uiState);
	registerBackend(pi, "cursor", uiState);
}

function registerBackend(pi: ExtensionAPI, backend: Backend, uiState: SharedUiState): void {
	const { id, label, cli, command: binaryName, permissionTool } = BACKENDS[backend];
	const root = configRoot(backend);
	const configPath = path.join(root, "config.json");
	const cachePath = backend === "cursor" ? path.join(root, "catalog.json") : undefined;
	let config = loadConfig(configPath);
	const runtime = new GrokRuntime(config, undefined, new AcpSessionStore(path.join(root, "sessions.json")), backend);
	const widgetKey = `${id}-activity`;
	let activeTools: readonly AcpToolRecord[] = [];
	let activePlan: AcpPlanRecord | undefined;
	let lastPersistedPlan = "";

	const syncLiveUi = () => {
		const ui = uiState.ui;
		if (!ui) return;
		if (activeTools.length || activePlan) {
			const toolsSnapshot = [...activeTools];
			const planSnapshot = activePlan;
			ui.setWidget(widgetKey, (_tui, theme) => renderActiveActivityWidget(toolsSnapshot, planSnapshot, theme, uiState.cwd));
			if (toolsSnapshot.length) {
				const latest = inferToolPresentation(toolsSnapshot[toolsSnapshot.length - 1]!, uiState.cwd);
				ui.setWorkingMessage(`${label}: ${latest.workingSummary}`);
			} else {
				ui.setWorkingMessage();
			}
		} else {
			ui.setWidget(widgetKey, undefined);
			ui.setWorkingMessage();
		}
	};

	const clearLiveUi = () => {
		activeTools = [];
		activePlan = undefined;
		syncLiveUi();
	};

	runtime.setActivitySink({
		onToolUpdate(_tool, running) {
			activeTools = running;
			syncLiveUi();
		},
		onToolComplete(tool, running) {
			activeTools = running;
			safeAppendEntry(pi, ACP_TOOL_ENTRY_TYPE, tool);
			syncLiveUi();
		},
		onPlan(plan) {
			activePlan = plan;
			syncLiveUi();
		},
		onMode(mode) {
			uiState.ui?.setStatus(id, `${label}: ${mode.modeId}`);
		},
		onTurnEnd() {
			if (activePlan) {
				const fingerprint = JSON.stringify(activePlan.entries);
				if (fingerprint !== lastPersistedPlan) {
					lastPersistedPlan = fingerprint;
					safeAppendEntry(pi, ACP_PLAN_ENTRY_TYPE, activePlan);
				}
			}
			clearLiveUi();
		},
	});
	pi.on("agent_end", () => clearLiveUi());
	let versionAtStartup: string | undefined;
	try { versionAtStartup = backendVersion(backend); } catch { /* CLI errors remain visible through doctor */ }
	// Registration must be immediate so Pi can select cached Grok models at
	// startup. Missing/expired catalogs use the default model until /model or
	// /grok-tether models refresh explicitly requests live discovery.
	const definitions = loadModelCache(versionAtStartup, cachePath);
	if (definitions) runtime.setDefinitions(definitions);
	const { provider, setModels } = createTetherProvider(backend, runtime, definitions?.map((item) => item.model), cachePath);
	pi.registerProvider(provider);

	pi.registerTool({
		name: permissionTool,
		label: `${label} Permission`,
		description: `Presents a pending ${label} ACP permission request. Only call IDs emitted by the provider are valid.`,
		parameters: requestParameters(),
		executionMode: "sequential",
		async execute(_id, params, _signal, _update, ctx) {
			const view = requireView(runtime.getInteraction(params.requestId), "permission");
			const labels = view.options.map((item, index) => `${index + 1}. ${item.label} [${item.kind.replaceAll("_", " ")}]`);
			let selected: string | undefined;
			try { selected = await ctx.ui.select(view.title, labels); } catch { /* headless denies */ }
			const index = selected === undefined ? -1 : labels.indexOf(selected);
			const option = index >= 0 ? view.options[index] : undefined;
			const response = option ? { outcome: { outcome: "selected", optionId: option.id } } : { outcome: { outcome: "cancelled" } };
			return result(params.requestId, response, option ? `Permission decision recorded: ${option.label}` : "Permission denied.", view, option?.label);
		},
		renderCall(args, theme, context) {
			return renderPermissionCall(args, theme, context, label, (requestId) => runtime.getInteraction(requestId));
		},
		renderResult(toolResult, options, theme, context) {
			return renderPermissionResult(toolResult, options, theme, context);
		},
	});

	pi.registerCommand(`${backend}-login`, {
		description: `Sign in to ${cli} and refresh the models in /model`,
		handler: async (args, ctx) => {
			if (args.trim()) return usage(ctx, `Usage: /${backend}-login`);
			if (!ctx.hasUI) return usage(ctx, `Run ${binaryName} login in a terminal to sign in without the Pi UI.`);
			const signedIn = await ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
				const loader = new BorderedLoader(tui, theme, `Waiting for ${label} sign-in (Esc to cancel)`, { cancellable: true });
				void loginBackend(backend, loader.signal, (line) => ctx.ui.notify(line, "info")).then(
					() => done(true),
					(error: unknown) => {
						done(false);
						ctx.ui.notify(loader.signal.aborted ? `${label} sign-in cancelled.` : errorMessage(error), loader.signal.aborted ? "info" : "error");
					},
				);
				return loader;
			});
			if (!signedIn) return;
			ctx.ui.notify(`Signed in to ${cli}.`, "info");
			await refreshModels(ctx);
		},
	});
	pi.registerCommand(`${backend}-status`, {
		description: `Check whether ${cli} credentials work`,
		handler: async (args, ctx) => {
			if (args.trim()) return usage(ctx, `Usage: /${backend}-status`);
			try {
				if (await runtime.checkAuth()) ctx.ui.notify(`${cli} is authenticated.`, "info");
				else ctx.ui.notify(`${cli} is not authenticated. Run /${backend}-login.`, "warning");
			} catch (error) { ctx.ui.notify(errorMessage(error), "error"); }
		},
	});

	pi.registerCommand(id, {
		description: `Inspect or configure the ${label} ACP provider`,
		handler: async (args, ctx) => {
			const tokens = args.trim() ? args.trim().split(/\s+/u) : [];
			const [command = "doctor", value, extra] = tokens;
			const doctorUsage = `Usage: /${id} [doctor|doctor-verbose|status|models|permissions|pi-tools|sessions clear]`;
			if (extra !== undefined) return usage(ctx, doctorUsage);
			if (command === "models") {
				if (value === "clear") {
					clearModelCache(cachePath);
					runtime.resetDefinitions();
					setModels([]);
					pi.registerProvider(provider);
					ctx.ui.notify(`${label} model cache cleared. Run /${id} models refresh.`, "info");
					return;
				}
				if (value && value !== "refresh") return usage(ctx, `Usage: /${id} models [refresh|clear]`);
				return refreshModels(ctx);
			}
			if (command === "permissions") {
				if (!isPermissionMode(value)) return usage(ctx, `Usage: /${id} permissions [prompt|auto-review|full-access]`);
				config = { ...config, permissions: value }; await update(config);
				ctx.ui.notify(`${label} permissions: ${value}`, value === "full-access" ? "warning" : "info"); return;
			}
			if (command === "pi-tools") {
				if (value !== "on" && value !== "off") return usage(ctx, `Usage: /${id} pi-tools [on|off]`);
				config = { ...config, piTools: value === "on" }; await update(config); ctx.ui.notify(`${label} Pi MCP tools: ${value}`, "info"); return;
			}
			if (command === "sessions" && value === "clear") { runtime.clearSessions(); ctx.ui.notify(`Saved ${label} ACP session bindings cleared.`, "info"); return; }
			if ((command !== "doctor" && command !== "status" && command !== "doctor-verbose") || value !== undefined) return usage(ctx, doctorUsage);
			let binary = "not found"; let version: string | undefined;
			try { binary = resolveBackendCommand(backend); version = cliVersion(binary); } catch { /* shown below */ }
			const snapshot = await runtime.snapshot(command === "doctor-verbose");
			ctx.ui.notify([
				`${label} ACP provider ${PACKAGE_VERSION}`,
				`CLI: ${binary} (${version ?? "unknown version"})`,
				`Permissions: ${snapshot.config.permissions}; Pi MCP tools: ${snapshot.config.piTools ? "on" : "off"}`,
				`Models: ${snapshot.models}; active bindings: ${snapshot.bindings}`,
				...snapshot.processes.flatMap((item) => {
					const summary = `• pid=${item.pid ?? "?"} session=${item.sessionId} model=${item.modelId} alive=${item.alive} restored=${item.restored} waiting=${item.waitingFor ?? "no"} tools=${item.waitingForTools} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp}${item.ignoredStdoutNoiseLines ? ` noise=${item.ignoredStdoutNoiseLines}` : ""}`;
					return item.stderrTail ? [summary, `  stderr: ${item.stderrTail}`] : [summary];
				}),
			].join("\n"), version ? "info" : "warning");
		},
	});

	pi.on("session_shutdown", async () => {
		clearLiveUi();
		uiState.ui?.setStatus(id, undefined);
		await runtime.close();
	});

	async function refreshModels(ctx: ExtensionCommandContext): Promise<void> {
		ctx.ui.notify(`Refreshing ${label} models...`, "info");
		try {
			const refreshed = await runtime.discoverModels();
			setModels(refreshed.map((item) => item.model));
			pi.registerProvider(provider);
			saveModelCache(refreshed, backendVersion(backend), cachePath);
			ctx.ui.notify(`${cli} models: ${refreshed.map((item) => item.id).join(", ")}. Select one in /model.`, "info");
		} catch (error) { ctx.ui.notify(errorMessage(error), "error"); }
	}

	async function update(next: GrokAcpConfig): Promise<void> { saveConfig(next, configPath); await runtime.updateConfig(next); }
}

function requestParameters() { return Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }); }
function requireView<K extends InteractionView["kind"]>(view: InteractionView | undefined, kind: K): Extract<InteractionView, { kind: K }> {
	if (!view || view.kind !== kind) throw new Error("This ACP interaction is missing, expired, or already used");
	return view as Extract<InteractionView, { kind: K }>;
}
function result(
	requestId: string,
	response: Record<string, unknown>,
	text: string,
	view?: InteractionView,
	decisionLabel?: string,
) {
	const details: InteractionToolResult = {
		kind: INTERACTION_RESULT_KIND,
		requestId,
		response,
		...(view ? { heading: view.heading, summary: view.summary } : {}),
		...(view?.target ? { target: view.target } : {}),
		...(view?.details ? { details: view.details } : {}),
		...(decisionLabel ? { decisionLabel } : {}),
	};
	return { content: [{ type: "text" as const, text }], details };
}
function safeAppendEntry<T>(pi: ExtensionAPI, customType: string, data: T): void {
	try { pi.appendEntry?.(customType, data); } catch { /* headless or unmounted session */ }
}
function usage(ctx: ExtensionCommandContext, message: string): void { ctx.ui.notify(message, "warning"); }
