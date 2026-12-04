import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config.js";

describe("config", () => {
	it("defaults to prompting for new installs", () => {
		const file = path.join(os.tmpdir(), crypto.randomUUID(), "missing.json");
		expect(loadConfig(file)).toEqual({ permissions: "prompt", piTools: true });
	});
	it("preserves an explicitly saved prompting policy", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-tether-policy-"));
		try {
			const file = path.join(root, "config.json");
			saveConfig({ permissions: "prompt", piTools: true }, file);
			expect(loadConfig(file).permissions).toBe("prompt");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
	it("round trips with private permissions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-tether-config-"));
		const file = path.join(root, "config.json");
		saveConfig({ permissions: "auto-review", piTools: false }, file);
		expect(loadConfig(file)).toEqual({ permissions: "auto-review", piTools: false });
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});
});
