import { describe, expect, it } from "vitest";
import { GrokProcess } from "../src/acp/process.js";

describe("Grok process", () => {
	it("uses the stdio agent without sharing a Grok leader", async () => {
		const child = new GrokProcess({ cwd: process.cwd(), command: process.execPath });
		try { expect(child.args).toEqual(["agent", "--no-leader", "stdio"]); }
		finally { await child.close(); }
	});
});
