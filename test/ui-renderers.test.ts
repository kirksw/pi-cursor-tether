import type { EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { buildPlanRecord, startToolRecord } from "../src/acp/tool-activity.js";
import { INTERACTION_RESULT_KIND } from "../src/constants.js";
import {
	renderAcpPlanCard,
	renderAcpToolCard,
	renderActiveActivityWidget,
	renderPermissionCall,
	renderPermissionResult,
	type PermissionRenderContext,
} from "../src/ui/renderers.js";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
	inverse: (text: string) => text,
} as unknown as Theme;

const entryOptions = (expanded: boolean): EntryRenderOptions => ({
	expanded,
	keyText: () => "ctrl+o",
	keyHint: (_id, desc) => `ctrl+o ${desc}`,
});

describe("Pi-native ACP UI renderers", () => {
	it("renders read tool cards compactly when collapsed and full content when expanded", () => {
		const record = startToolRecord("cursor", {
			toolCallId: "r1",
			title: "Read file",
			kind: "read",
			status: "completed",
			locations: [{ path: "/repo/src/index.ts", line: 1 }],
			content: [{ type: "content", content: { type: "text", text: "const a = 1;\nconst b = 2;" } }],
		});
		const collapsed = renderAcpToolCard(record, entryOptions(false), mockTheme, "/repo");
		const collapsedText = collapsed?.render(100).join("\n") ?? "";
		expect(collapsedText).toContain("read src/index.ts:1 [cursor]");
		expect(collapsedText).toContain("2 lines");
		expect(collapsedText).not.toContain("const a = 1;");

		const expanded = renderAcpToolCard(record, entryOptions(true), mockTheme, "/repo");
		const expandedText = expanded?.render(100).join("\n") ?? "";
		expect(expandedText).toContain("const a = 1;");
		expect(expandedText).toContain("const b = 2;");
	});

	it("renders edit tool diffs and bash tail previews", () => {
		const edit = startToolRecord("cursor", {
			toolCallId: "e1",
			title: "Edit file",
			kind: "edit",
			status: "completed",
			content: [{ type: "diff", path: "/repo/a.ts", oldText: "oldLine\n", newText: "newLine\n" }],
		});
		const editText = renderAcpToolCard(edit, entryOptions(true), mockTheme, "/repo")?.render(100).join("\n") ?? "";
		expect(editText).toContain("edit a.ts [cursor]");
		expect(editText).toContain("oldLine");
		expect(editText).toContain("newLine");

		const bash = startToolRecord("cursor", {
			toolCallId: "b1",
			title: "Shell",
			kind: "execute",
			status: "completed",
			rawInput: { command: "seq 1 8" },
			content: [{ type: "content", content: { type: "text", text: "1\n2\n3\n4\n5\n6\n7\n8" } }],
		});
		const bashCollapsed = renderAcpToolCard(bash, entryOptions(false), mockTheme, "/repo")?.render(100).join("\n") ?? "";
		expect(bashCollapsed).toContain("$ seq 1 8 [cursor]");
		expect(bashCollapsed).toContain("3 earlier lines");
		expect(bashCollapsed).toContain("8");
	});

	it("renders plan cards, live activity widget, and permission tool call/result cleanly", () => {
		const plan = buildPlanRecord("cursor", [
			{ content: "Read code", status: "completed", priority: "high" },
			{ content: "Run tests", status: "in_progress", priority: "medium" },
		]);
		const planText = renderAcpPlanCard(plan, entryOptions(false), mockTheme)?.render(100).join("\n") ?? "";
		expect(planText).toContain("Cursor plan (1/2)");
		expect(planText).toContain("✓ Read code");
		expect(planText).toContain("● Run tests");

		const running = startToolRecord("cursor", {
			toolCallId: "run-1",
			title: "Shell",
			kind: "execute",
			status: "in_progress",
			rawInput: { command: "npm test" },
		});
		const widgetText = renderActiveActivityWidget([running], plan, mockTheme, "/repo").render(100).join("\n");
		expect(widgetText).toContain("$ npm test [cursor]");
		expect(widgetText).toContain("Running...");
		expect(widgetText).toContain("Cursor plan (1/2)");

		const state: Record<string, unknown> = {};
		const context = {
			args: { requestId: "req-1" },
			toolCallId: "req-1",
			invalidate: () => {},
			lastComponent: undefined,
			state,
			cwd: "/repo",
			executionStarted: true,
			argsComplete: true,
			isPartial: false,
			expanded: false,
			showImages: false,
			isError: false,
			durationMs: undefined,
			outputPad: 1,
			keyText: () => "ctrl+o",
			keyHint: (_id: string, desc: string) => `ctrl+o ${desc}`,
		} as unknown as PermissionRenderContext;

		const callComponent = renderPermissionCall(
			{ requestId: "req-1" },
			mockTheme,
			context,
			"Cursor",
			() => ({
				id: "req-1",
				kind: "permission",
				title: "Run command — npm test",
				heading: "Run command",
				target: "npm test",
				summary: "Run command — npm test",
				details: "command: npm test",
				options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
			}),
		);
		expect(callComponent.render(100).join("\n")).toContain("Cursor permission Run command — npm test");
		expect(callComponent.render(100).join("\n")).not.toContain("req-1");

		const resComponent = renderPermissionResult(
			{
				content: [{ type: "text", text: "Permission decision recorded: Allow once" }],
				details: {
					kind: INTERACTION_RESULT_KIND,
					requestId: "req-1",
					response: { outcome: { outcome: "selected", optionId: "allow" } },
					heading: "Run command",
					summary: "Run command — npm test",
					details: "command: npm test",
					decisionLabel: "Allow once",
				},
			},
			{ expanded: true, isPartial: false },
			mockTheme,
			context,
		);
		const resText = resComponent.render(100).join("\n");
		expect(resText).toContain("✓ Allow once");
		expect(resText).toContain("command: npm test");
	});
});
