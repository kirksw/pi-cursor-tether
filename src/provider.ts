import type {
	Api,
	ApiStreamOptions,
	AssistantMessageEventStream,
	Context,
	Model,
	Provider,
	RefreshModelsContext,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { loginBackend } from "./acp/auth.js";
import { saveModelCache } from "./acp/model-cache.js";
import { backendVersion, resolveBackendCommand } from "./acp/process.js";
import { BACKENDS, MANAGED_AUTH_MARKER, type Backend } from "./constants.js";
import { loadConfig } from "./config.js";
import { FALLBACK_MODELS } from "./models.js";
import { GrokRuntime } from "./runtime.js";

type TetherApi = typeof BACKENDS[Backend]["id"];

export interface GrokProviderBundle<A extends TetherApi = "grok-tether"> {
	provider: Provider<A>;
	runtime: GrokRuntime;
	setModels: (next: readonly Model<"grok-tether">[]) => void;
}

export function createGrokProvider(
	runtime = new GrokRuntime(loadConfig()),
	initialModels: readonly Model<"grok-tether">[] = FALLBACK_MODELS,
): GrokProviderBundle {
	return createTetherProvider("grok", runtime, initialModels);
}

export function createTetherProvider<B extends Backend>(
	backend: B, runtime: GrokRuntime, initialModels: readonly Model<"grok-tether">[] = FALLBACK_MODELS, cachePath?: string,
): GrokProviderBundle<typeof BACKENDS[B]["id"]> {
	type A = typeof BACKENDS[B]["id"];
	const { id, label, cli, apiKey } = BACKENDS[backend];
	const mapModels = (next: readonly Model<"grok-tether">[]): Model<A>[] =>
		withDefault(next).map((model) => ({ ...model, api: id, provider: id }));
	let models = mapModels(initialModels);
	const setModels = (next: readonly Model<"grok-tether">[]) => { models = mapModels(next); };
	const provider: Provider<A> = {
		id,
		name: `${label} Tether`,
		auth: {
			oauth: {
				name: cli,
				loginLabel: `Sign in with ${label}`,
				async login(interaction) {
					interaction.notify({ type: "progress", message: `Starting ${cli} login...` });
					await loginBackend(backend, interaction.signal, (message) => interaction.notify({ type: "info", message }));
					return { type: "oauth", refresh: MANAGED_AUTH_MARKER, access: MANAGED_AUTH_MARKER, expires: Number.MAX_SAFE_INTEGER };
				},
				async refresh(credential) { return credential; },
				async toAuth() { return { apiKey: MANAGED_AUTH_MARKER }; },
			},
			apiKey: {
				name: `${cli} credentials`,
				async check({ ctx }) {
					for (const key of backend === "cursor" ? [apiKey, "CURSOR_AUTH_TOKEN"] : [apiKey]) {
						if (await ctx.env(key)) return { type: "api_key", source: key };
					}
					if (cliAvailable(backend)) return { type: "api_key", source: `${cli} (CLI-managed)` };
					return undefined;
				},
				async resolve({ ctx }) {
					for (const key of backend === "cursor" ? [apiKey, "CURSOR_AUTH_TOKEN"] : [apiKey]) {
						if (await ctx.env(key)) return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: key };
					}
					if (cliAvailable(backend)) return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: `${cli} (CLI-managed)` };
					return undefined;
				},
			},
		},
		getModels: () => models,
		async refreshModels(context: RefreshModelsContext) {
			if (!context.allowNetwork) return;
			try {
				const definitions = await runtime.discoverModels(MANAGED_AUTH_MARKER, context.signal);
				const discovered = definitions.map((item) => item.model);
				if (!discovered.length) return;
				saveModelCache(definitions, backendVersion(backend), cachePath);
				await context.publish({ update: () => setModels(discovered) });
			} catch { /* retain offline fallback */ }
		},
		stream(model, context, options) { return stream(runtime, model, context, options); },
		streamSimple(model, context, options) { return stream(runtime, model, context, options); },
	};
	return { provider, runtime, setModels };
}

function stream<A extends TetherApi>(runtime: GrokRuntime, model: Model<A>, context: Context, options: ApiStreamOptions<A> | SimpleStreamOptions | undefined): AssistantMessageEventStream {
	return runtime.stream(model, context, options as SimpleStreamOptions | undefined).stream;
}

export const GROK_ACP_API = "grok-tether" satisfies Api;

function withDefault(models: readonly Model<"grok-tether">[]): Model<"grok-tether">[] {
	return [...FALLBACK_MODELS, ...models.filter((model) => model.id !== "default")];
}

function cliAvailable(backend: Backend): boolean {
	try { resolveBackendCommand(backend); return true; } catch { return false; }
}
