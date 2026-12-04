import { describe, expect, it } from "vitest";
import {
	buildPlanRecord,
	extractPermissionSummary,
	inferToolPresentation,
	mergeToolRecord,
	startToolRecord,
} from "../src/acp/tool-activity.js";

describe("ACP tool activity mapping", () => {
	it("maps Cursor native read, execute, edit/write, search, and fetch calls to Pi-native presentations", () => {
		const read = startToolRecord("cursor", {
			toolCallId: "t1",
			title: "Read file",
			kind: "read",
			status: "in_progress",
			locations: [{ path: "/repo/src/app.ts", line: 10 }],
			rawInput: { path: "/repo/src/app.ts", offset: 10, limit: 25 },
		});
		expect(inferToolPresentation(read, "/repo")).toMatchObject({
			piTool: "read",
			label: "read",
			target: "src/app.ts:10-34",
		});

		const bash = startToolRecord("cursor", {
			toolCallId: "t2",
			title: "Run shell command",
			kind: "execute",
			status: "in_progress",
			rawInput: { command: "git status --short" },
		});
		expect(inferToolPresentation(bash, "/repo")).toMatchObject({
			piTool: "bash",
			label: "$",
			target: "git status --short",
		});

		const edit = startToolRecord("cursor", {
			toolCallId: "t3",
			title: "Edit file",
			kind: "edit",
			status: "completed",
			content: [{ type: "diff", path: "/repo/src/app.ts", oldText: "old", newText: "new" }],
		});
		expect(inferToolPresentation(edit, "/repo")).toMatchObject({
			piTool: "edit",
			label: "edit",
			target: "src/app.ts",
		});

		const write = startToolRecord("cursor", {
			toolCallId: "t4",
			title: "Edit file",
			kind: "edit",
			status: "completed",
			content: [{ type: "diff", path: "/repo/src/new.ts", newText: "hello" }],
		});
		expect(inferToolPresentation(write, "/repo")).toMatchObject({
			piTool: "write",
			label: "write",
			target: "src/new.ts",
		});

		const grep = startToolRecord("cursor", {
			toolCallId: "t5",
			title: "Search codebase",
			kind: "search",
			status: "completed",
			rawInput: { pattern: "fooBar", path: "/repo/src" },
		});
		expect(inferToolPresentation(grep, "/repo")).toMatchObject({
			piTool: "grep",
			label: "grep",
			target: "/fooBar/ in src",
		});

		const fetchTool = startToolRecord("grok", {
			toolCallId: "t6",
			title: "Fetch docs",
			kind: "fetch",
			status: "completed",
			rawInput: { url: "https://example.com/docs" },
		});
		expect(inferToolPresentation(fetchTool, "/repo")).toMatchObject({
			piTool: "fetch",
			label: "fetch",
			target: "https://example.com/docs",
		});
	});

	it("merges tool_call_update deltas, extracts diffs/output, and redacts secrets", () => {
		const started = startToolRecord("cursor", {
			toolCallId: "call-1",
			title: "Run command",
			kind: "execute",
			status: "in_progress",
			rawInput: { command: "echo ok" },
		});
		const completed = mergeToolRecord(started, "cursor", {
			toolCallId: "call-1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "ok\nXAI_API_KEY=secret-123" } }],
		});
		expect(completed.status).toBe("completed");
		expect(completed.command).toBe("echo ok");
		expect(completed.output).toContain("ok");
		expect(completed.output).not.toContain("secret-123");
	});

	it("builds structured plan records and human-readable permission summaries", () => {
		const plan = buildPlanRecord("cursor", [
			{ content: "Inspect files", status: "completed", priority: "high" },
			{ content: "Patch bug", status: "in_progress", priority: "medium" },
		]);
		expect(plan.entries).toHaveLength(2);
		expect(plan.agent).toBe("Cursor");

		const perm = extractPermissionSummary({
			toolCallId: "perm-1",
			title: "Run shell command",
			kind: "execute",
			rawInput: { command: "npm test" },
		}, "cursor", "/repo");
		expect(perm.summary).toBe("Run shell command — npm test");
		expect(perm.details).toContain("command: npm test");
	});
});
