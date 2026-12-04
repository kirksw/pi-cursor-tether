import type { Tool } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { PiMcpBridge } from "../src/mcp/bridge.js";

const tools: Tool[] = [
	{
		name: "echo",
		description: "Echo text",
		parameters: Type.Object({ text: Type.String() }),
	},
	{
		name: "action",
		description: "Run literal action",
		parameters: Type.Object({
			mode: Type.Union([Type.Literal("add"), Type.Literal("remove")]),
		}),
	},
];

describe("PiMcpBridge", () => {
	it("authenticates, lists namespaced tools, and revalidates arguments", async () => {
		const onCall = vi.fn(async ({ arguments: args }) => ({
			content: [{ type: "text" as const, text: String(args.text) }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual(["pi_echo", "pi_action"]);
			const actionSchema = catalog.tools.find((tool) => tool.name === "pi_action")?.inputSchema as { properties?: { mode?: { anyOf?: Array<{ const?: string }> } } };
			expect(actionSchema.properties?.mode?.anyOf?.map((item) => item.const)).toEqual(["add", "remove"]);
			const invalid = await client.callTool({ name: "pi_echo", arguments: { text: 7 } });
			expect(invalid.isError).toBe(true);
			expect(JSON.stringify(invalid.content)).toContain("/text");
			expect(onCall).not.toHaveBeenCalled();
			const valid = await client.callTool({ name: "pi_echo", arguments: { text: "hello" } });
			expect(valid.content).toEqual([{ type: "text", text: "hello" }]);
			expect(onCall).toHaveBeenCalledOnce();
			const unauthorized = await fetch(descriptor.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauthorized.status).toBe(401);
			const crossOrigin = await fetch(descriptor.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://attacker.invalid",
					authorization: descriptor.headers[0]!.value,
				},
				body: "{}",
			});
			expect(crossOrigin.status).toBe(403);
			const badJson = await fetch(descriptor.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: descriptor.headers[0]!.value,
				},
				body: "{not-json",
			});
			expect(badJson.status).toBe(400);
			const tooLarge = await fetch(descriptor.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: descriptor.headers[0]!.value,
				},
				body: "x".repeat(1024 * 1024 + 16),
			});
			expect(tooLarge.status).toBe(413);
		} finally {
			await client.close();
			await bridge.close();
		}
	});
});
