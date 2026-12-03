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

import { hasCursorLogin, loginCursor } from "./acp/auth.js";
import { saveModelCache } from "./acp/model-cache.js";
import { cursorVersion } from "./acp/process.js";
import { MANAGED_AUTH_MARKER } from "./constants.js";
import { loadConfig } from "./config.js";
import { FALLBACK_MODELS } from "./models.js";
import { CursorRuntime } from "./runtime.js";

export interface CursorProviderBundle {
	provider: Provider<"cursor-tether">;
	runtime: CursorRuntime;
	setModels: (next: readonly Model<"cursor-tether">[]) => void;
}

export function createCursorProvider(
	runtime = new CursorRuntime(loadConfig()),
	initialModels: readonly Model<"cursor-tether">[] = FALLBACK_MODELS,
): CursorProviderBundle {
	let models = [...initialModels];
	const setModels = (next: readonly Model<"cursor-tether">[]) => { models = [...next]; };
	// Pi checks provider auth for multiple models during startup. Share the CLI
	// check rather than launching `cursor-agent status` once per model.
	let loginCheck: Promise<boolean> | undefined;
	let loginCheckedAt = 0;
	const checkCliLogin = (): Promise<boolean> => {
		if (!loginCheck || Date.now() - loginCheckedAt >= 30_000) {
			loginCheckedAt = Date.now();
			loginCheck = hasCursorLogin().catch(() => false);
		}
		return loginCheck;
	};
	const provider: Provider<"cursor-tether"> = {
		id: "cursor-tether",
		name: "Cursor Tether",
		auth: {
			oauth: {
				name: "Cursor Agent CLI",
				loginLabel: "Sign in with Cursor",
				async login(interaction) {
					interaction.notify({ type: "progress", message: "Checking Cursor Agent CLI authentication…" });
					await loginCursor(interaction.signal, (message) => interaction.notify({ type: "info", message }));
					loginCheck = undefined;
					return { type: "oauth", refresh: MANAGED_AUTH_MARKER, access: MANAGED_AUTH_MARKER, expires: Number.MAX_SAFE_INTEGER };
				},
				async refresh(credential) { return credential; },
				async toAuth() { return { apiKey: MANAGED_AUTH_MARKER }; },
			},
			apiKey: {
				name: "Cursor CLI credentials",
				async check({ ctx }) {
					if (await ctx.env("CURSOR_API_KEY")) return { type: "api_key", source: "CURSOR_API_KEY" };
					if (await ctx.env("CURSOR_AUTH_TOKEN")) return { type: "api_key", source: "CURSOR_AUTH_TOKEN" };
					if (await checkCliLogin()) return { type: "api_key", source: "Cursor Agent CLI login" };
					return undefined;
				},
				async resolve({ ctx }) {
					if (await ctx.env("CURSOR_API_KEY")) return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: "CURSOR_API_KEY" };
					if (await ctx.env("CURSOR_AUTH_TOKEN")) return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: "CURSOR_AUTH_TOKEN" };
					if (await checkCliLogin()) return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: "Cursor Agent CLI login" };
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
				saveModelCache(definitions, cursorVersion());
				await context.publish({ update: () => setModels(discovered) });
			} catch { /* retain offline fallback */ }
		},
		stream(model, context, options) { return stream(runtime, model, context, options); },
		streamSimple(model, context, options) { return stream(runtime, model, context, options); },
	};
	return { provider, runtime, setModels };
}

function stream(runtime: CursorRuntime, model: Model<"cursor-tether">, context: Context, options: ApiStreamOptions<"cursor-tether"> | SimpleStreamOptions | undefined): AssistantMessageEventStream {
	return runtime.stream(model, context, options as SimpleStreamOptions | undefined).stream;
}

export const CURSOR_ACP_API = "cursor-tether" satisfies Api;
