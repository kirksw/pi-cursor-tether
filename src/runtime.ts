import type {
	ContentBlock,
	InitializeResponse,
	NewSessionResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionConfigOption,
	SessionNotification,
} from "@agentclientprotocol/sdk";
import { getCurrentTools, type Api, type Context, type Model, type SimpleStreamOptions, type ThinkingLevel, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { matchesPrefix } from "pi-tether-core/request";

import { GrokAcpConnection, type GrokConnectionOptions } from "./acp/connection.js";
import { cursorSignedIn } from "./acp/auth.js";
import { abortError, GrokAcpError } from "./acp/errors.js";
import { mapSessionUpdate } from "./acp/events.js";
import { AcpSessionStore } from "./acp/session-store.js";
import {
	buildPlanRecord,
	extractPermissionSummary,
	mergeToolRecord,
	startToolRecord,
	type AcpActivitySink,
	type AcpToolRecord,
} from "./acp/tool-activity.js";
import type { GrokAcpConfig, PermissionMode } from "./config.js";
import {
	BACKENDS,
	INTERACTION_RESULT_KIND,
	MANAGED_AUTH_MARKER,
	type Backend,
} from "./constants.js";
import { PiMcpBridge, piToolFingerprint, type PiToolInvocation } from "./mcp/bridge.js";
import {
	FALLBACK_DEFINITIONS,
	cursorModelChoice,
	dedupeDefinitions,
	hasOptionValue,
	parseGrokSessionModels,
	parseModelRecords,
	resolveReasoningConfig,
	type GrokModelDefinition,
} from "./models.js";
import { buildPromptParts, type PromptParts } from "./stream/context.js";
import { PiEventWriter } from "./stream/pi-events.js";
import { usageFromPrompt } from "./stream/usage.js";

const INTERACTION_TIMEOUT_MS = 5 * 60_000;
const TOOL_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;

type TetherModel = Model<Api>;
type InteractionKind = "permission";

export type InteractionView = {
	id: string;
	kind: "permission";
	title: string;
	heading: string;
	target?: string;
	summary: string;
	details?: string;
	options: Array<{ id: string; label: string; kind: string }>;
};

export interface InteractionToolResult {
	kind: typeof INTERACTION_RESULT_KIND;
	requestId: string;
	response: Record<string, unknown>;
	heading?: string;
	target?: string;
	summary?: string;
	details?: string;
	decisionLabel?: string;
}

interface PendingInteraction {
	id: string;
	kind: InteractionKind;
	toolName: string;
	view: InteractionView;
	resolve: (response: never) => void;
	cancelResponse: Record<string, unknown>;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
	invocation: PiToolInvocation;
	resolve: (result: CallToolResult) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface Binding {
	key: string;
	cwd: string;
	connection: GrokAcpConnection;
	initialize: InitializeResponse;
	session: NewSessionResponse;
	configOptions: SessionConfigOption[];
	modelId: string;
	initialModelId: string | undefined;
	messageCount: number;
	historyFingerprint: string;
	expectedAssistantFingerprint: string | undefined;
	pendingContextCount: number;
	pendingContextFingerprint: string;
	queue: Promise<void>;
	writer: PiEventWriter | undefined;
	interaction: PendingInteraction | undefined;
	pendingTools: Map<string, PendingPiTool>;
	activeTools: Map<string, AcpToolRecord>;
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	turnCompletion: Promise<void> | undefined;
	abortRequested: boolean;
	timedOut: boolean;
	piSessionId: string | undefined;
	restored: boolean;
	completedTurns: number;
}

export interface RuntimeSnapshot {
	bindings: number;
	config: GrokAcpConfig;
	models: number;
	processes: Array<{
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		alive: boolean;
		restored: boolean;
		waitingFor?: InteractionKind;
		waitingForTools: number;
		agentVersion?: string;
		mcpHttp: boolean;
		ignoredStdoutNoiseLines: number;
		stderrTail?: string;
	}>;
}

export type GrokConnectionFactory = (options: GrokConnectionOptions) => GrokAcpConnection;

export class GrokRuntime {
	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly resolvedBindings = new Set<Binding>();
	private readonly sessionStore: AcpSessionStore;
	private readonly connectionFactory: GrokConnectionFactory;
	private definitions = new Map(FALLBACK_DEFINITIONS.map((item) => [item.id, item]));
	private activitySink: AcpActivitySink | undefined;
	private disposed = false;
	private config: GrokAcpConfig;

	constructor(config: GrokAcpConfig, connectionFactory?: GrokConnectionFactory, sessionStore = new AcpSessionStore(), readonly backend: Backend = "grok") {
		this.config = { ...config };
		this.connectionFactory = connectionFactory ?? ((options) => new GrokAcpConnection(options));
		this.sessionStore = sessionStore;
	}

	setActivitySink(sink: AcpActivitySink | undefined): void {
		this.activitySink = sink;
	}

	stream(model: TetherModel, context: Context, options: SimpleStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model);
		void this.runQueued(model, context, options, writer).catch((error: unknown) => writer.fail(error, options.signal?.aborted === true || isAbort(error)));
		return writer;
	}

	async discoverModels(apiKey?: string, signal?: AbortSignal): Promise<GrokModelDefinition[]> {
		this.assertActive();
		if (signal?.aborted) throw abortError();
		const connection = this.connectionFactory({
			cwd: process.cwd(),
			...this.connectionOptions(apiKey, "prompt"),
		});
		try {
			const initialize = await connection.initialize(signal);
			await this.authenticate(connection, initialize, signal, apiKey);
			const session = await connection.newSession(process.cwd(), signal);
			let discovered: GrokModelDefinition[] = [];
			if (this.backend === "cursor") {
				try { discovered = parseModelRecords(await connection.listCursorModels(session.sessionId, signal)); }
				catch (error) { if (signal?.aborted || !connection.process.alive) throw error; }
			}
			const definitions = dedupeDefinitions(discovered.length ? discovered : parseGrokSessionModels(session));
			if (!definitions.length) throw new GrokAcpError("protocol", `${BACKENDS[this.backend].label} did not advertise any models for this login.`);
			this.setDefinitions(definitions);
			return definitions;
		} finally { await connection.close(); }
	}

	async checkAuth(): Promise<boolean> {
		this.assertActive();
		const connection = this.connectionFactory({ cwd: process.cwd(), backend: this.backend });
		try {
			await this.authenticate(connection, await connection.initialize());
			return true;
		} catch (error) {
			if (error instanceof GrokAcpError && error.code === "auth") return false;
			throw error;
		} finally { await connection.close(); }
	}

	private connectionOptions(apiKey: string | undefined, permissionMode: PermissionMode): Pick<GrokConnectionOptions, "backend" | "permissionMode" | "env"> {
		return {
			backend: this.backend,
			permissionMode,
			...(apiKey && apiKey !== MANAGED_AUTH_MARKER ? { env: { ...process.env, [BACKENDS[this.backend].apiKey]: apiKey } } : {}),
		};
	}

	private async authenticate(connection: GrokAcpConnection, initialize: InitializeResponse, signal?: AbortSignal, apiKey?: string): Promise<void> {
		if (this.backend === "grok") return authenticateGrok(connection, initialize, signal);
		if (!(await cursorSignedIn(connection.process.command, this.connectionOptions(apiKey, "prompt").env, signal))) {
			throw new GrokAcpError("auth", "Cursor is not signed in. Run /cursor-login in Pi or cursor-agent login in a terminal.");
		}
		const method = initialize.authMethods?.find((item) => item.id === "cursor_login");
		if (method) await connection.authenticate({ methodId: method.id }, signal);
	}

	setDefinitions(definitions: readonly GrokModelDefinition[]): void {
		if (definitions.length) this.definitions = new Map(definitions.map((item) => [item.id, item]));
	}

	resetDefinitions(): void {
		this.definitions = new Map(FALLBACK_DEFINITIONS.map((item) => [item.id, item]));
	}

	getInteraction(id: string): InteractionView | undefined {
		for (const binding of this.resolvedBindings) if (binding.interaction?.id === id) return binding.interaction.view;
		return undefined;
	}

	async updateConfig(config: GrokAcpConfig): Promise<void> {
		const rotate = config.permissions !== this.config.permissions || config.piTools !== this.config.piTools;
		this.config = { ...config };
		if (rotate) await this.closeBindings();
		else await Promise.allSettled([...this.resolvedBindings].map((binding) => this.applyConfiguration(binding, binding.modelId)));
	}

	clearSessions(): void { this.sessionStore.clear(); }

	async snapshot(verbose = false): Promise<RuntimeSnapshot> {
		const processes = await Promise.all([...this.bindings.values()].map(async (pending) => {
			const binding = await pending;
			return {
				...(binding.connection.process.pid === undefined ? {} : { pid: binding.connection.process.pid }),
				generation: binding.connection.process.generation,
				sessionId: binding.session.sessionId,
				modelId: binding.modelId,
				alive: binding.connection.process.alive,
				restored: binding.restored,
				...(binding.interaction ? { waitingFor: binding.interaction.kind } : {}),
				waitingForTools: binding.pendingTools.size,
				...(binding.initialize.agentInfo?.version ? { agentVersion: binding.initialize.agentInfo.version } : {}),
				mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
				ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
				...(verbose && binding.connection.process.stderrTail ? { stderrTail: binding.connection.process.stderrTail } : {}),
			};
		}));
		return { bindings: this.bindings.size, config: { ...this.config }, models: this.definitions.size, processes };
	}

	async close(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.closeBindings();
	}

	private async closeBindings(): Promise<void> {
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			cancelInteraction(binding);
			cancelPiTools(binding, `${BACKENDS[this.backend].label} session closed before Pi returned the tool result`);
		}
		this.resolvedBindings.clear();
		await Promise.allSettled(pending.map(async (item) => {
			const binding = await item;
			await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
		}));
	}

	private async runQueued(model: TetherModel, context: Context, options: SimpleStreamOptions, writer: PiEventWriter): Promise<void> {
		this.assertActive();
		const persistent = Boolean(options.sessionId);
		const key = options.sessionId ? `sid:${options.sessionId}` : this.findContinuationKey(context) ?? `ephemeral:${crypto.randomUUID()}`;
		const tools = context.messages.some((message) => message.role === "system") ? getCurrentTools(context.messages) : context.tools ?? [];
		let binding = await this.getBinding(key, model.id, options.apiKey, writer, tools, context.messages, options.signal);

		if (binding.interaction || binding.pendingTools.size) {
			const pendingInteraction = binding.interaction;
			const interactionResult = pendingInteraction ? findInteractionResult(context, pendingInteraction.id, pendingInteraction.toolName) : undefined;
			const toolResults = [...binding.pendingTools.values()].map((pending) => ({ pending, message: findToolResult(context, pending.invocation.id, pending.invocation.name) }));
			if ((pendingInteraction && !interactionResult) || toolResults.some((item) => !item.message)) {
				cancelInteraction(binding);
				cancelPiTools(binding, "Pi continued without returning every requested tool result");
				await this.dropBinding(key, binding);
				binding = await this.getBinding(key, model.id, options.apiKey, writer, tools, context.messages, options.signal);
			} else {
				binding.writer = writer;
				binding.pendingContextCount = context.messages.length;
				binding.pendingContextFingerprint = messagesFingerprint(context.messages);
				if (pendingInteraction && interactionResult) {
					binding.interaction = undefined;
					clearTimeout(pendingInteraction.timer);
					pendingInteraction.resolve(validateInteractionResponse(pendingInteraction, interactionResult.response) as never);
				}
				for (const { pending, message } of toolResults) {
					clearTimeout(pending.timer);
					binding.pendingTools.delete(pending.invocation.id);
					pending.resolve(toMcpToolResult(message as ToolResultMessage));
				}
				await this.awaitContinuation(binding, writer, options.signal);
				return;
			}
		}

		if (binding.toolFingerprint !== piToolFingerprint(tools)) {
			await this.dropBinding(key, binding);
			binding = await this.getBinding(key, model.id, options.apiKey, writer, tools, context.messages, options.signal);
		}

		const previous = binding.queue;
		let release!: () => void;
		binding.queue = new Promise((resolve) => { release = resolve; });
		await previous;
		let completeTurn: (() => void) | undefined;
		let dropAfterTurn = false;
		try {
			if (!matchesPrefix(context.messages, { length: binding.messageCount, hash: binding.historyFingerprint }, messagesFingerprint)) {
				if (binding.piSessionId) this.sessionStore.remove(binding.piSessionId);
				await this.dropBinding(key, binding);
				binding = await this.getBinding(key, model.id, options.apiKey, writer, tools, context.messages, options.signal);
			}
			binding.writer = writer;
			binding.timedOut = false;
			await this.applyConfiguration(binding, model.id, options.reasoning, options.signal);
			const fresh = binding.messageCount === 0;
			let unseenStart = binding.messageCount;
			const expected = context.messages[unseenStart];
			if (!fresh && expected?.role === "assistant" && binding.expectedAssistantFingerprint === messageFingerprint(expected)) unseenStart += 1;
			const parts = adaptPromptToCapabilities(buildPromptParts(context, fresh, unseenStart, this.backend), binding.initialize, this.backend);
			binding.pendingContextCount = context.messages.length;
			binding.pendingContextFingerprint = messagesFingerprint(context.messages);
			binding.turnCompletion = new Promise((resolve) => { completeTurn = resolve; });
			const response = await binding.connection.prompt({ sessionId: binding.session.sessionId, prompt: parts.prompt }, options.signal);
			const activeWriter = binding.writer ?? writer;
			if (binding.abortRequested) throw abortError();
			if (binding.timedOut || activeWriter.finished) {
				dropAfterTurn = true;
				return;
			}
			activeWriter.message.usage = usageFromPrompt(response);
			activeWriter.message.rawStopReason = response.stopReason;
			binding.messageCount = binding.pendingContextCount || parts.messageCount;
			binding.historyFingerprint = binding.pendingContextFingerprint;
			binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
			binding.completedTurns += 1;
			this.persistBinding(binding);
			if (response.stopReason === "cancelled") throw abortError();
			this.flushActiveTools(binding, "completed");
			activeWriter.done(response.stopReason === "max_tokens" || response.stopReason === "max_turn_requests" ? "length" : "stop");
		} catch (error) {
			this.flushActiveTools(binding, "failed");
			binding.writer?.fail(error, isAbort(error));
			if (!binding.connection.process.alive || binding.timedOut) dropAfterTurn = true;
			throw error;
		} finally {
			this.flushActiveTools(binding, "failed");
			this.activitySink?.onTurnEnd?.();
			completeTurn?.();
			binding.turnCompletion = undefined;
			binding.abortRequested = false;
			binding.timedOut = false;
			binding.writer = undefined;
			release();
			if (!persistent || dropAfterTurn) await this.dropBinding(key, binding);
		}
	}

	private async getBinding(key: string, modelId: string, apiKey: string | undefined, writer: PiEventWriter, tools: NonNullable<Context["tools"]>, messages: Context["messages"], signal?: AbortSignal): Promise<Binding> {
		const existing = this.bindings.get(key);
		if (existing) return existing;
		const created = this.createBinding(key, modelId, apiKey, writer, tools, messages, signal).catch((error) => { this.bindings.delete(key); throw error; });
		this.bindings.set(key, created);
		return created;
	}

	private async createBinding(key: string, modelId: string, apiKey: string | undefined, writer: PiEventWriter, tools: NonNullable<Context["tools"]>, messages: Context["messages"], signal?: AbortSignal): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		const connection = this.connectionFactory({
			cwd,
			...this.connectionOptions(apiKey, this.config.permissions),
			handlers: {
				onUpdate: (notification) => this.consumeUpdate(binding, notification),
				onPermission: (request) => this.requestPermission(binding, request),
			},
		});
		try {
			const initialize = await connection.initialize(signal);
			await this.authenticate(connection, initialize, signal, apiKey);
			if (this.config.piTools && tools.length && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({ tools, onCall: (invocation) => this.requestPiTool(binding, invocation) });
			}
			const descriptor = bridge ? await bridge.start() : undefined;
			const mcpServers = descriptor ? [descriptor] : [];
			const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
			const saved = piSessionId ? this.sessionStore.get(piSessionId) : undefined;
			let session: NewSessionResponse | undefined;
			let restored = false;
			if (saved?.cwd === cwd && initialize.agentCapabilities?.loadSession === true) {
				if (!matchesPrefix(messages, { length: saved.messageCount, hash: saved.historyFingerprint }, messagesFingerprint)) {
					this.sessionStore.remove(saved.piSessionId);
				} else {
					try {
						const loaded = await connection.loadSession(saved.acpSessionId, cwd, mcpServers, signal, this.backend === "grok" ? sessionPolicy(this.config.permissions) : undefined);
						session = { sessionId: saved.acpSessionId, ...loaded };
						restored = true;
					} catch { this.sessionStore.remove(saved.piSessionId); }
				}
			}
			session ??= await connection.newSession(cwd, signal, mcpServers, this.backend === "grok" ? sessionPolicy(this.config.permissions) : undefined);
			const initialConfigOptions = session.configOptions ?? [];
			const created: Binding = {
				key, cwd, connection, initialize, session,
				configOptions: initialConfigOptions,
				modelId,
				initialModelId: currentModelValue(initialConfigOptions, session.models?.currentModelId),
				messageCount: restored && saved ? saved.messageCount : 0,
				historyFingerprint: restored && saved ? saved.historyFingerprint : messagesFingerprint([]),
				expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
				pendingContextCount: 0,
				pendingContextFingerprint: messagesFingerprint([]),
				queue: Promise.resolve(), writer,
				interaction: undefined,
				pendingTools: new Map(), activeTools: new Map(), toolBatchTimer: undefined, bridge,
				toolFingerprint: piToolFingerprint(tools), turnCompletion: undefined,
				abortRequested: false, timedOut: false, piSessionId, restored,
				completedTurns: restored ? 1 : 0,
			};
			binding = created;
			if (this.backend === "cursor" && this.config.permissions === "prompt") {
				const mode = findOption(created.configOptions, "mode");
				if (mode && hasOptionValue(mode, "ask")) {
					if (mode.currentValue !== "ask") created.configOptions = await connection.setConfig(session.sessionId, mode.id, "ask", signal);
				} else if (session.modes?.availableModes.some((item) => item.id === "ask")) {
					if (session.modes.currentModeId !== "ask") await connection.setMode(session.sessionId, "ask", signal);
				} else if (restored) {
					try { await connection.setMode(session.sessionId, "ask", signal); }
					catch { throw new GrokAcpError("protocol", "Cursor did not advertise Ask mode; no prompt was sent."); }
				} else {
					throw new GrokAcpError("protocol", "Cursor did not advertise Ask mode; no prompt was sent.");
				}
			}
			await this.applyConfiguration(created, modelId, undefined, signal);
			this.resolvedBindings.add(created);
			void connection.process.exited.then(() => {
				this.resolvedBindings.delete(created);
				void bridge?.close();
				const current = this.bindings.get(key);
				if (current) void current.then((value) => value === created && this.bindings.delete(key));
			});
			return created;
		} catch (error) {
			await Promise.allSettled([connection.close(), bridge?.close() ?? Promise.resolve()]);
			throw error;
		}
	}

	private async applyConfiguration(binding: Binding, modelId: string, reasoning?: ThinkingLevel, signal?: AbortSignal): Promise<void> {
		let options = binding.configOptions;
		const modelOption = findOption(options, "model");
		const targetModelId = modelId === "default" ? binding.initialModelId : modelId;
		if (targetModelId) {
			if (modelOption) {
				const value = this.backend === "cursor"
					? cursorModelChoice(modelOption, targetModelId)
					: hasOptionValue(modelOption, targetModelId) ? targetModelId : undefined;
				if (!value) {
					if (modelId !== "default") {
						throw new GrokAcpError("invalid_input", `${BACKENDS[this.backend].label} no longer advertises ${targetModelId}. Run /${BACKENDS[this.backend].id} models refresh.`);
					}
				} else if (currentValue(modelOption) !== value) {
					options = await binding.connection.setConfig(binding.session.sessionId, modelOption.id, value, signal);
				}
			} else if (binding.session.models?.currentModelId !== targetModelId) {
				await binding.connection.setModel(binding.session.sessionId, targetModelId, signal);
				if (binding.session.models) binding.session.models.currentModelId = targetModelId;
			}
		}
		binding.modelId = modelId;

		for (const desired of [
			...resolveReasoningConfig(options, reasoning),
		]) {
			const option = options.find((item) => item.id === desired.id);
			if (option && hasOptionValue(option, desired.value) && currentValue(option) !== desired.value) options = await binding.connection.setConfig(binding.session.sessionId, option.id, desired.value, signal);
		}
		binding.configOptions = options;
	}

	private requestPermission(binding: Binding | undefined, request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		if (!binding?.writer || binding.writer.finished || binding.interaction || request.sessionId !== binding.session.sessionId) return Promise.resolve({ outcome: { outcome: "cancelled" } });
		if (this.config.permissions === "full-access") {
			const option = request.options.find((item) => item.kind === "allow_always") ?? request.options.find((item) => item.kind === "allow_once");
			if (option) return Promise.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
		}
		const summary = extractPermissionSummary(request.toolCall, this.backend, binding.cwd);
		const title = summary.details ? `${summary.summary}\n\n${summary.details}` : summary.summary;
		return this.beginInteraction(binding, "permission", BACKENDS[this.backend].permissionTool, {
			id: "",
			kind: "permission",
			title,
			heading: summary.heading,
			...(summary.target ? { target: summary.target } : {}),
			summary: summary.summary,
			...(summary.details ? { details: summary.details } : {}),
			options: request.options.map((item) => ({ id: item.optionId, label: item.name, kind: item.kind })),
		}, { outcome: { outcome: "cancelled" } });
	}

	private beginInteraction<T>(binding: Binding, kind: InteractionKind, toolName: string, view: InteractionView, cancelResponse: Record<string, unknown>): Promise<T> {
		const id = crypto.randomUUID();
		return new Promise<T>((resolve) => {
			const timer = setTimeout(() => {
				if (binding.interaction?.id !== id) return;
				binding.interaction = undefined;
				binding.timedOut = true;
				resolve(cancelResponse as T);
				if (!binding.writer || binding.writer.finished) void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			}, INTERACTION_TIMEOUT_MS);
			timer.unref();
			if (binding.toolBatchTimer) {
				clearTimeout(binding.toolBatchTimer);
				binding.toolBatchTimer = undefined;
			}
			binding.interaction = { id, kind, toolName, view: { ...view, id } as InteractionView, resolve: resolve as (response: never) => void, cancelResponse, timer };
			binding.writer?.toolCall(id, toolName, { requestId: id });
			binding.writer?.done("toolUse");
		});
	}

	private requestPiTool(binding: Binding | undefined, invocation: PiToolInvocation): Promise<CallToolResult> {
		if (!binding?.writer || binding.writer.finished || binding.interaction) return Promise.resolve({ content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }], isError: true });
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				if (!binding.pendingTools.delete(invocation.id)) return;
				binding.timedOut = true;
				resolve({ content: [{ type: "text", text: "Pi tool call timed out" }], isError: true });
				if (!binding.writer || binding.writer.finished) void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			}, TOOL_TIMEOUT_MS);
			timer.unref();
			binding.pendingTools.set(invocation.id, { invocation, resolve, timer });
			binding.writer?.toolCall(invocation.id, invocation.name, invocation.arguments);
			if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
			binding.toolBatchTimer = setTimeout(() => { binding.toolBatchTimer = undefined; binding.writer?.done("toolUse"); }, TOOL_BATCH_MS);
			binding.toolBatchTimer.unref();
		});
	}

	private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
		if (!binding || notification.sessionId !== binding.session.sessionId) return;
		const update = notification.update;
		if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
			binding.configOptions = update.configOptions;
			return;
		}
		if (this.activitySink) {
			if (update.sessionUpdate === "tool_call") {
				const record = startToolRecord(this.backend, update);
				if (record.status === "completed" || record.status === "failed") {
					binding.activeTools.delete(record.toolCallId);
					this.activitySink.onToolComplete?.(record, [...binding.activeTools.values()]);
				} else {
					binding.activeTools.set(record.toolCallId, record);
					this.activitySink.onToolUpdate?.(record, [...binding.activeTools.values()]);
				}
				return;
			}
			if (update.sessionUpdate === "tool_call_update") {
				const record = mergeToolRecord(binding.activeTools.get(update.toolCallId), this.backend, update);
				if (record.status === "completed" || record.status === "failed") {
					binding.activeTools.delete(record.toolCallId);
					this.activitySink.onToolComplete?.(record, [...binding.activeTools.values()]);
				} else {
					binding.activeTools.set(record.toolCallId, record);
					this.activitySink.onToolUpdate?.(record, [...binding.activeTools.values()]);
				}
				return;
			}
			if (update.sessionUpdate === "plan") {
				if (update.entries.length) this.activitySink.onPlan?.(buildPlanRecord(this.backend, update.entries));
				return;
			}
			if (update.sessionUpdate === "current_mode_update") {
				this.activitySink.onMode?.({ backend: this.backend, agent: BACKENDS[this.backend].label, modeId: update.currentModeId });
				return;
			}
		}
		if (!binding.writer) return;
		for (const activity of mapSessionUpdate(notification, BACKENDS[this.backend].label)) {
			if (activity.type === "text") {
				binding.writer.text(activity.delta);
			} else if (activity.type === "thought") binding.writer.thinking(activity.delta);
			else if (activity.type === "tool" || activity.type === "plan" || activity.type === "status") binding.writer.thinking(activity.text);
		}
	}

	private flushActiveTools(binding: Binding, status: "completed" | "failed"): void {
		if (!binding.activeTools.size) return;
		const remaining = [...binding.activeTools.values()];
		binding.activeTools.clear();
		for (const tool of remaining) {
			this.activitySink?.onToolComplete?.({ ...tool, status }, []);
		}
	}

	private async awaitContinuation(binding: Binding, writer: PiEventWriter, signal?: AbortSignal): Promise<void> {
		const completion = Promise.race([binding.turnCompletion ?? Promise.resolve(), writer.closed]);
		if (!signal) { await completion; return; }
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			if (binding.abortRequested) return;
			binding.abortRequested = true;
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			killTimer = setTimeout(() => void binding.connection.close(), 1_500);
			killTimer.unref?.();
		};
		if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
		try { await completion; } finally { signal.removeEventListener("abort", abort); if (killTimer) clearTimeout(killTimer); }
	}

	private findContinuationKey(context: Context): string | undefined {
		for (const binding of this.resolvedBindings) {
			if (!binding.interaction && !binding.pendingTools.size) continue;
			const interactionReady = !binding.interaction || Boolean(findInteractionResult(context, binding.interaction.id, binding.interaction.toolName));
			const toolsReady = [...binding.pendingTools.values()].every((pending) => Boolean(findToolResult(context, pending.invocation.id, pending.invocation.name)));
			if (interactionReady && toolsReady) return binding.key;
		}
		return undefined;
	}

	private persistBinding(binding: Binding): void {
		if (!binding.piSessionId || binding.completedTurns < 1) return;
		this.sessionStore.save({
			piSessionId: binding.piSessionId, acpSessionId: binding.session.sessionId, acpModelId: binding.modelId, cwd: binding.cwd,
			messageCount: binding.messageCount, historyFingerprint: binding.historyFingerprint,
			...(binding.expectedAssistantFingerprint ? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint } : {}), lastActive: Date.now(),
		});
	}

	private async dropBinding(key: string, binding: Binding): Promise<void> {
		const current = this.bindings.get(key);
		if (current && await current === binding) this.bindings.delete(key);
		this.resolvedBindings.delete(binding);
		cancelInteraction(binding);
		cancelPiTools(binding, `${BACKENDS[this.backend].label} session closed before Pi returned the tool result`);
		await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
	}

	private assertActive(): void { if (this.disposed) throw new GrokAcpError("process_exit", `${BACKENDS[this.backend].label} ACP runtime is closed`); }
}

function sessionPolicy(permissions: PermissionMode): Record<string, boolean> {
	return { yoloMode: permissions === "full-access", autoMode: permissions === "auto-review" };
}

async function authenticateGrok(connection: GrokAcpConnection, initialize: InitializeResponse, signal?: AbortSignal): Promise<void> {
	const methodId = initialize._meta?.defaultAuthMethodId;
	// With no cached credentials Grok advertises no default; do not start an interactive ACP login.
	if (typeof methodId !== "string" || !initialize.authMethods?.some((method) => method.id === methodId)) {
		throw new GrokAcpError("auth", "Grok is not signed in. Run /grok-login in Pi or grok login in a terminal.");
	}
	await connection.authenticate({ methodId }, signal);
}

function adaptPromptToCapabilities(parts: PromptParts, initialize: InitializeResponse, backend: Backend): PromptParts {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	const output: ContentBlock[] = [];
	for (const block of parts.prompt) {
		if (block.type === "image" && capabilities?.image !== true) throw new GrokAcpError("invalid_input", `This ${BACKENDS[backend].label} ACP runtime did not advertise image input`);
		if (block.type === "resource" && capabilities?.embeddedContext !== true) {
			if ("text" in block.resource) output.push({ type: "text", text: block.resource.text });
			continue;
		}
		output.push(block);
	}
	return { ...parts, prompt: output };
}

function currentModelValue(options: readonly SessionConfigOption[], fallback?: string): string | undefined {
	const option = findOption(options, "model");
	return option && typeof option.currentValue === "string" ? option.currentValue : fallback;
}

function findOption(options: readonly SessionConfigOption[], category: string): SessionConfigOption | undefined { return options.find((item) => item.category === category || item.id === category); }
function currentValue(option: SessionConfigOption): string | boolean { return option.currentValue; }

function findInteractionResult(context: Context, id: string, toolName: string): InteractionToolResult | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message?.role !== "toolResult" || message.toolName !== toolName || message.toolCallId !== id) continue;
		const details = message.details as Partial<InteractionToolResult> | undefined;
		if (details?.kind === INTERACTION_RESULT_KIND && details.requestId === id && details.response && typeof details.response === "object") return details as InteractionToolResult;
		return { kind: INTERACTION_RESULT_KIND, requestId: id, response: { outcome: { outcome: "cancelled" } } };
	}
	return undefined;
}

function validateInteractionResponse(pending: PendingInteraction, response: Record<string, unknown>): Record<string, unknown> {
	const outcome = asRecord(response.outcome);
	if (!outcome || typeof outcome.outcome !== "string") return pending.cancelResponse;
	if (outcome.outcome === "cancelled") return { outcome: { outcome: "cancelled" } };
	if (outcome.outcome === "selected" && typeof outcome.optionId === "string" && pending.view.options.some((option) => option.id === outcome.optionId)) {
		return { outcome: { outcome: "selected", optionId: outcome.optionId } };
	}

	return pending.cancelResponse;
}

function asRecord(value: unknown): Record<string, unknown> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }

function messagesFingerprint(messages: Context["messages"]): string { return createHash("sha256").update(messages.map(messageFingerprint).join("\n")).digest("hex"); }
function messageFingerprint(message: Context["messages"][number]): string {
	const value = message.role === "user" ? { role: message.role, content: message.content } : message.role === "assistant" ? { role: message.role, provider: message.provider, model: message.model, content: message.content } : message.role === "system" ? { ...message, timestamp: undefined } : { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, content: message.content, isError: message.isError };
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}
function findToolResult(context: Context, id: string, name: string): ToolResultMessage | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) { const message = context.messages[index]; if (message?.role === "toolResult" && message.toolCallId === id && message.toolName === name) return message; }
	return undefined;
}
function toMcpToolResult(message: ToolResultMessage): CallToolResult { return { content: message.content.map((block) => block.type === "text" ? { type: "text" as const, text: block.text } : { type: "image" as const, data: block.data, mimeType: block.mimeType }), isError: message.isError }; }
function cancelInteraction(binding: Binding): void {
	const pending = binding.interaction;
	if (!pending) return;
	clearTimeout(pending.timer);
	pending.resolve(pending.cancelResponse as never);
	binding.interaction = undefined;
}
function cancelPiTools(binding: Binding, reason: string): void {
	if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
	binding.toolBatchTimer = undefined;
	for (const pending of binding.pendingTools.values()) { clearTimeout(pending.timer); pending.resolve({ content: [{ type: "text", text: reason }], isError: true }); }
	binding.pendingTools.clear();
}
function isAbort(error: unknown): boolean { return error instanceof GrokAcpError ? error.code === "aborted" : error instanceof DOMException && error.name === "AbortError"; }
