import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKENDS, type Backend } from "./constants.js";

export type PermissionMode = "prompt" | "auto-review" | "full-access";

export interface GrokAcpConfig {
	permissions: PermissionMode;
	piTools: boolean;
}

export function configRoot(backend: Backend): string {
	return path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), BACKENDS[backend].id);
}
export const CONFIG_ROOT = configRoot("grok");
export const CONFIG_PATH = path.join(CONFIG_ROOT, "config.json");

const DEFAULT_CONFIG: GrokAcpConfig = {
	permissions: "prompt",
	piTools: true,
};

export function loadConfig(file = CONFIG_PATH): GrokAcpConfig {
	try {
		if (fs.statSync(file).size > 64 * 1024) return { ...DEFAULT_CONFIG };
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
		return {
			permissions: isPermissionMode(value.permissions) ? value.permissions : DEFAULT_CONFIG.permissions,
			piTools: typeof value.piTools === "boolean" ? value.piTools : DEFAULT_CONFIG.piTools,
		};
	} catch { return { ...DEFAULT_CONFIG }; }
}

export function saveConfig(config: GrokAcpConfig, file = CONFIG_PATH): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "prompt" || value === "auto-review" || value === "full-access";
}
