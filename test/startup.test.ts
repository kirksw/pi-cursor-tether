import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";


afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("startup CLI checks", () => {
	it("reuses the discovery version once, then checks it afresh on demand", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-startup-"));
		const oldPath = process.env.PATH;
		const oldCommand = process.env.PI_GROK_TETHER_COMMAND;
		try {
			const calls = path.join(root, "calls");
			const binary = path.join(root, "grok");
			fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\nif [ "$1" = '--version' ]; then echo v1; fi\n`);
			fs.chmodSync(binary, 0o700);
			process.env.PATH = root;
			delete process.env.PI_GROK_TETHER_COMMAND;
			vi.resetModules();
			const { resolveGrokCommand, grokVersion } = await import("../src/acp/process.js");
			expect(resolveGrokCommand()).toBe("grok");
			expect(resolveGrokCommand()).toBe("grok");
			expect(grokVersion()).toBe("v1");
			expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual(["--version"]);
			expect(grokVersion()).toBe("v1");
			expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual(["--version", "--version"]);
		} finally {
			if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
			if (oldCommand === undefined) delete process.env.PI_GROK_TETHER_COMMAND; else process.env.PI_GROK_TETHER_COMMAND = oldCommand;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reuses Cursor discovery version once at startup", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-startup-"));
		const oldPath = process.env.PATH;
		const oldCommand = process.env.PI_CURSOR_TETHER_COMMAND;
		try {
			const calls = path.join(root, "calls");
			const binary = path.join(root, "cursor-agent");
			fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\nif [ "$1" = '--version' ]; then echo cursor-v1; fi\n`);
			fs.chmodSync(binary, 0o700);
			process.env.PATH = root;
			delete process.env.PI_CURSOR_TETHER_COMMAND;
			vi.resetModules();
			const { resolveCursorCommand, cursorVersion } = await import("../src/acp/process.js");
			expect(resolveCursorCommand()).toBe("cursor-agent");
			expect(cursorVersion()).toBe("cursor-v1");
			expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual(["--version"]);
			expect(cursorVersion()).toBe("cursor-v1");
			expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual(["--version", "--version"]);
		} finally {
			if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
			if (oldCommand === undefined) delete process.env.PI_CURSOR_TETHER_COMMAND; else process.env.PI_CURSOR_TETHER_COMMAND = oldCommand;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

});
