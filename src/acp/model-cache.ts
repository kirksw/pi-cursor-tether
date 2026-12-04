import fs from "node:fs";
import { CONFIG_ROOT } from "../config.js";
import path from "node:path";
import type { GrokModelDefinition } from "../models.js";
import { parseModelRecords } from "../models.js";

const DEFAULT_PATH = path.join(CONFIG_ROOT, "models.json");
// Last-known models are safe to show before online refresh, but cannot linger indefinitely.
export const MODEL_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;

interface ModelCacheFile {
	version: 1;
	grokVersion: string;
	fetchedAt: number;
	models: Array<{ value: string; name: string; configOptions: GrokModelDefinition["configOptions"]; contextTokens?: number }>;
}

export function loadModelCache(
	grokVersion: string | undefined,
	file = DEFAULT_PATH,
	maxAgeMs = MODEL_CACHE_MAX_AGE_MS,
): GrokModelDefinition[] | undefined {
	if (!grokVersion) return undefined;
	try {
		if (fs.statSync(file).size > MAX_CACHE_BYTES) return undefined;
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ModelCacheFile>;
		if (
			parsed.version !== 1 ||
			parsed.grokVersion !== grokVersion ||
			typeof parsed.fetchedAt !== "number" ||
			parsed.fetchedAt > Date.now() + 5 * 60_000 ||
			Date.now() - parsed.fetchedAt > maxAgeMs ||
			!Array.isArray(parsed.models)
		) return undefined;
		const definitions = parseModelRecords({ models: parsed.models });
		return definitions.length ? definitions : undefined;
	} catch { return undefined; }
}

export function saveModelCache(
	definitions: readonly GrokModelDefinition[],
	grokVersion: string | undefined,
	file = DEFAULT_PATH,
): void {
	if (!grokVersion || !definitions.length) return;
	const data: ModelCacheFile = {
		version: 1,
		grokVersion,
		fetchedAt: Date.now(),
		models: definitions.map((item) => ({ value: item.id, name: item.name, configOptions: item.configOptions, ...(item.contextTokens === undefined ? {} : { contextTokens: item.contextTokens }) })),
	};
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(data)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

export function clearModelCache(file = DEFAULT_PATH): void { fs.rmSync(file, { force: true }); }
