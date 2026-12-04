import { describe, expect, it } from "vitest";
import { mapSessionUpdate } from "../src/acp/events.js";

describe("ACP updates", () => {
	it("streams agent text without interpreting it as an account error", () => {
		const text = "Check your settings to continue";
		expect(mapSessionUpdate({ sessionId: "id", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })).toEqual([{ type: "text", delta: text }]);
	});
});
