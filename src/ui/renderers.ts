import {
	generateDiffString,
	getLanguageFromPath,
	highlightCode,
	renderDiff,
	type AgentToolResult,
	type EntryRenderOptions,
	type Theme,
	type ToolDefinition,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";

import {
	displayPath,
	inferToolPresentation,
	type AcpPlanRecord,
	type AcpToolRecord,
} from "../acp/tool-activity.js";
import type { InteractionToolResult, InteractionView } from "../runtime.js";

export type PermissionRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

const PREVIEW_LINES = 5;
const DIFF_PREVIEW_LINES = 20;

export function renderAcpToolCard(
	record: AcpToolRecord | undefined,
	options: EntryRenderOptions,
	theme: Theme,
	cwd?: string,
): Component | undefined {
	if (!record || typeof record !== "object" || typeof record.title !== "string") return undefined;
	const box = new Box(1, 1, bgForStatus(record.status, theme));
	populateToolBox(box, record, options, theme, cwd);
	return box;
}

export function renderAcpPlanCard(
	plan: AcpPlanRecord | undefined,
	options: EntryRenderOptions,
	theme: Theme,
): Component | undefined {
	if (!plan || !Array.isArray(plan.entries) || !plan.entries.length) return undefined;
	const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
	populatePlanBox(box, plan, options, theme);
	return box;
}

export function renderActiveActivityWidget(
	activeTools: readonly AcpToolRecord[],
	activePlan: AcpPlanRecord | undefined,
	theme: Theme,
	cwd?: string,
): Component {
	const container = new Container();
	const widgetOptions: EntryRenderOptions = {
		expanded: false,
		keyText: () => "",
		keyHint: (_id, desc) => theme.fg("dim", desc),
	};
	for (const tool of activeTools) {
		const box = new Box(1, 1, bgForStatus(tool.status, theme));
		populateToolBox(box, tool, widgetOptions, theme, cwd);
		container.addChild(box);
	}
	if (activePlan && activePlan.entries.length) {
		if (activeTools.length) container.addChild(new Spacer(1));
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		populatePlanBox(box, activePlan, widgetOptions, theme);
		container.addChild(box);
	}
	return container;
}

export function renderPermissionCall(
	args: { requestId?: string },
	theme: Theme,
	context: PermissionRenderContext,
	label: string,
	getView: (requestId: string) => InteractionView | undefined,
): Component {
	const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	const state = context.state as Record<string, unknown>;
	const view = typeof args?.requestId === "string" ? getView(args.requestId) : undefined;
	if (view) {
		state.heading = view.heading;
		state.target = view.target;
		state.summary = view.summary;
	}
	const summary = (typeof state.summary === "string" ? state.summary : undefined)
		?? (typeof state.heading === "string" ? state.heading : undefined);
	const header = theme.fg("toolTitle", theme.bold(`${label} permission`));
	text.setText(summary ? `${header} ${theme.fg("accent", summary)}` : header);
	return text;
}

export function renderPermissionResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: PermissionRenderContext,
): Component {
	const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	if (options.isPartial) {
		text.setText(theme.fg("warning", "Waiting for permission decision..."));
		return text;
	}
	const state = context.state as Record<string, unknown>;
	const details = result.details && typeof result.details === "object" ? result.details as Partial<InteractionToolResult> : undefined;
	if (details?.summary) state.summary = details.summary;
	if (details?.heading) state.heading = details.heading;
	const outcome = (details?.response as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
	const decisionLabel = details?.decisionLabel;
	let line: string;
	if (outcome === "selected" && decisionLabel) {
		const rejected = /reject|deny|cancel|block/iu.test(decisionLabel);
		line = rejected
			? theme.fg("warning", `✗ ${decisionLabel}`)
			: theme.fg("success", `✓ ${decisionLabel}`);
	} else {
		line = theme.fg("warning", "✗ Permission cancelled");
	}
	const detailText = details?.details;
	if (detailText) {
		if (options.expanded) {
			const indented = detailText.split("\n").map((row) => theme.fg("muted", `  ${row}`)).join("\n");
			line += `\n${indented}`;
		} else {
			line += ` ${theme.fg("dim", "(")}${context.keyHint("app.tools.expand", "for details")}${theme.fg("dim", ")")}`;
		}
	}
	text.setText(line);
	return text;
}

function populateToolBox(
	box: Box,
	record: AcpToolRecord,
	options: EntryRenderOptions,
	theme: Theme,
	cwd?: string,
): void {
	const presentation = inferToolPresentation(record, cwd);
	const badge = theme.fg("dim", ` [${record.backend}]`);
	const header = formatHeader(presentation.piTool, presentation.label, presentation.target, theme) + badge;
	box.addChild(new Text(header, 0, 0));

	if (record.diffs.length) {
		for (const diff of record.diffs) {
			if (record.diffs.length > 1) {
				box.addChild(new Text(theme.fg("muted", displayPath(diff.path, cwd)), 0, 0));
			}
			const diffLines = formatDiffLines(diff.oldText ?? "", diff.newText, diff.path, theme);
			const shown = options.expanded ? diffLines : diffLines.slice(0, DIFF_PREVIEW_LINES);
			const remaining = diffLines.length - shown.length;
			let body = `\n${shown.join("\n")}`;
			if (remaining > 0) {
				body += formatExpandHint(remaining, "more lines", options, theme);
			}
			box.addChild(new Text(body, 0, 0));
		}
	}

	const output = record.output?.trimEnd();
	if (!output) {
		if (record.status === "pending" || record.status === "in_progress") {
			box.addChild(new Text(theme.fg("muted", "Running..."), 0, 0));
		}
		return;
	}

	const isError = record.status === "failed";
	const rawLines = output.split("\n");

	if (presentation.piTool === "read" && !isError) {
		if (!options.expanded) {
			const hint = `${rawLines.length} line${rawLines.length === 1 ? "" : "s"}`;
			const expand = options.keyHint("app.tools.expand", "to expand");
			box.addChild(new Text(theme.fg("muted", `${hint}, `) + expand, 0, 0));
			return;
		}
		const highlighted = highlightLines(output, record.path, theme);
		box.addChild(new Text(`\n${highlighted.join("\n")}`, 0, 0));
		return;
	}

	if (isError) {
		const shown = options.expanded ? rawLines : rawLines.slice(0, PREVIEW_LINES);
		const remaining = rawLines.length - shown.length;
		let body = `\n${shown.map((line) => theme.fg("error", replaceTabs(line))).join("\n")}`;
		if (remaining > 0) body += formatExpandHint(remaining, "more lines", options, theme);
		box.addChild(new Text(body, 0, 0));
		return;
	}

	if (presentation.piTool === "bash") {
		const styled = rawLines.map((line) => theme.fg("toolOutput", replaceTabs(line)));
		if (options.expanded || styled.length <= PREVIEW_LINES) {
			box.addChild(new Text(`\n${styled.join("\n")}`, 0, 0));
			return;
		}
		const hidden = styled.length - PREVIEW_LINES;
		const tail = styled.slice(-PREVIEW_LINES).join("\n");
		box.addChild(new Text(`${formatExpandHint(hidden, "earlier lines", options, theme)}\n${tail}`, 0, 0));
		return;
	}

	const styled = rawLines.map((line) => theme.fg("toolOutput", replaceTabs(line)));
	const shown = options.expanded ? styled : styled.slice(0, PREVIEW_LINES);
	const remaining = styled.length - shown.length;
	let body = `\n${shown.join("\n")}`;
	if (remaining > 0) body += formatExpandHint(remaining, "more lines", options, theme);
	box.addChild(new Text(body, 0, 0));
}

function populatePlanBox(box: Box, plan: AcpPlanRecord, options: EntryRenderOptions, theme: Theme): void {
	const completed = plan.entries.filter((entry) => entry.status === "completed").length;
	const header = `${theme.fg("toolTitle", theme.bold(`${plan.agent} plan`))} ${theme.fg("muted", `(${completed}/${plan.entries.length})`)}`;
	const limit = options.expanded ? plan.entries.length : Math.min(plan.entries.length, 6);
	const rows = plan.entries.slice(0, limit).map((entry) => {
		const icon = entry.status === "completed"
			? theme.fg("success", "✓")
			: entry.status === "in_progress"
				? theme.fg("accent", "●")
				: theme.fg("dim", "○");
		const text = entry.status === "completed" ? theme.fg("muted", entry.content) : theme.fg("toolOutput", entry.content);
		return `${icon} ${text}`;
	});
	const remaining = plan.entries.length - limit;
	let body = `${header}\n${rows.join("\n")}`;
	if (remaining > 0) body += formatExpandHint(remaining, "more items", options, theme);
	box.addChild(new Text(body, 0, 0));
}

function formatHeader(piTool: string, label: string, target: string | undefined, theme: Theme): string {
	if (piTool === "bash") {
		return theme.fg("toolTitle", theme.bold(`$ ${target ?? "..."}`));
	}
	if (piTool === "tool") {
		return target
			? `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("muted", target)}`
			: theme.fg("toolTitle", theme.bold(label));
	}
	const title = theme.fg("toolTitle", theme.bold(label));
	return target ? `${title} ${theme.fg("accent", target)}` : title;
}

function formatDiffLines(oldText: string, newText: string, filePath: string, theme: Theme): string[] {
	const { diff } = generateDiffString(oldText, newText);
	if (!diff.trim()) return [theme.fg("muted", "(no textual changes)")];
	try {
		return renderDiff(diff, { filePath }).split("\n");
	} catch {
		return diff.split("\n").map((line) => {
			if (line.startsWith("+")) return theme.fg("success", replaceTabs(line));
			if (line.startsWith("-")) return theme.fg("error", replaceTabs(line));
			return theme.fg("dim", replaceTabs(line));
		});
	}
}

function highlightLines(code: string, filePath: string | undefined, theme: Theme): string[] {
	const normalized = replaceTabs(code);
	const lang = filePath ? getLanguageFromPath(filePath) : undefined;
	if (lang) {
		try {
			return highlightCode(normalized, lang).map(replaceTabs);
		} catch { /* fall back when global theme is not initialized */ }
	}
	return normalized.split("\n").map((line) => theme.fg("toolOutput", line));
}

function formatExpandHint(count: number, noun: string, options: EntryRenderOptions, theme: Theme): string {
	const hint = options.keyHint("app.tools.expand", "to expand");
	return hint
		? `${theme.fg("muted", `\n... (${count} ${noun},`)} ${hint}${theme.fg("muted", ")")}`
		: theme.fg("muted", `\n... (${count} ${noun})`);
}

function bgForStatus(status: AcpToolRecord["status"], theme: Theme): (text: string) => string {
	if (status === "failed") return (text) => theme.bg("toolErrorBg", text);
	if (status === "completed") return (text) => theme.bg("toolSuccessBg", text);
	return (text) => theme.bg("toolPendingBg", text);
}

function replaceTabs(text: string): string {
	return text.replace(/\t/gu, "   ");
}
