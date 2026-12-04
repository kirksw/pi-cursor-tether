import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GrokAcpConnection } from "../src/acp/connection.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-grok.mjs", import.meta.url));
const make = (scenario = "normal") => new GrokAcpConnection({ cwd: path.dirname(fixture), command: process.execPath, args: [fixture, scenario], operationTimeoutMs: 2_000, initializeTimeoutMs: 2_000 });

describe("Grok ACP connection", () => {
	it("initializes, authenticates, discovers and configures", async () => {
		const connection = make();
		try {
			const initialized = await connection.initialize();
			expect(initialized.authMethods?.[0]?.id).toBe("cached_token");
			await connection.authenticate({ methodId: "cached_token" });
			const session = await connection.newSession(process.cwd());
			expect(session.configOptions?.find((item) => item.id === "model")?.currentValue).toBe("grok-4.6");
			const options = await connection.setConfig(session.sessionId, "model", "test-model");
			expect(options.find((item) => item.id === "model")?.currentValue).toBe("test-model");
		} finally { await connection.close(); }
	});

	it("fails bounded malformed output", async () => {
		const connection = make("malformed");
		await expect(connection.initialize()).rejects.toThrow(/malformed JSON/iu);
		await connection.close();
	});
});
