import type {
	PlanEntry,
	RequestPermissionRequest,
	ToolCall,
	ToolCallContent,
	ToolCallLocation,
	ToolCallStatus,
	ToolCallUpdate,
	ToolKind,
} from "@agentclientprotocol/sdk";
import path from "node:path";

import { BACKENDS, type Backend } from "../constants.js";
import { redact } from "./errors.js";

export const ACP_TOOL_ENTRY_TYPE = "acp-tether-tool-v1";
export const ACP_PLAN_ENTRY_TYPE = "acp-tether-plan-v1";

const MAX_OUTPUT_CHARS = 16_000;
const MAX_DIFF_CHARS = 64_000;
const MAX_DIFFS = 8;
const MAX_LOCATIONS = 16;
const MAX_PLAN_ENTRIES = 32;

export interface AcpToolDiff {
	path: string;
	oldText?: string;
	newText: string;
}

export interface AcpToolLocation {
	path: string;
	line?: number;
}

export interface AcpToolRecord {
	backend: Backend;
	agent: string;
	toolCallId: string;
	title: string;
	kind: ToolKind;
	status: ToolCallStatus;
	locations: AcpToolLocation[];
	command?: string;
	path?: string;
	line?: number;
	limit?: number;
	pattern?: string;
	url?: string;
	argsPreview?: string;
	output?: string;
	diffs: AcpToolDiff[];
}

export interface AcpPlanEntry {
	content: string;
	status: string;
	priority?: string;
}

export interface AcpPlanRecord {
	backend: Backend;
	agent: string;
	entries: AcpPlanEntry[];
}

export interface AcpModeRecord {
	backend: Backend;
	agent: string;
	modeId: string;
}

export interface AcpActivitySink {
	onToolUpdate?: (tool: AcpToolRecord, activeTools: readonly AcpToolRecord[]) => void;
	onToolComplete?: (tool: AcpToolRecord, activeTools: readonly AcpToolRecord[]) => void;
	onPlan?: (plan: AcpPlanRecord) => void;
	onMode?: (mode: AcpModeRecord) => void;
	onTurnEnd?: () => void;
}

export type PiNativeToolKind =
	| "read"
	| "edit"
	| "write"
	| "bash"
	| "grep"
	| "find"
	| "ls"
	| "delete"
	| "move"
	| "fetch"
	| "mode"
	| "tool";

export interface ToolPresentation {
	piTool: PiNativeToolKind;
	label: string;
	target?: string;
	workingSummary: string;
}

export interface PermissionSummary {
	heading: string;
	kind?: ToolKind;
	target?: string;
	summary: string;
	details?: string;
}

export function startToolRecord(backend: Backend, update: ToolCall): AcpToolRecord {
	const locations = extractLocations(update.locations);
	const extracted = extractContent(update.content, update.rawOutput);
	const input = extractInputMetadata(update.rawInput, locations, extracted.diffs);
	return {
		backend,
		agent: BACKENDS[backend].label,
		toolCallId: clean(update.toolCallId, 256),
		title: clean(update.title || update.toolCallId, 400),
		kind: update.kind ?? "other",
		status: update.status ?? "in_progress",
		locations,
		...input,
		...(extracted.output ? { output: extracted.output } : {}),
		diffs: extracted.diffs,
	};
}

export function mergeToolRecord(existing: AcpToolRecord | undefined, backend: Backend, update: ToolCallUpdate): AcpToolRecord {
	const base: AcpToolRecord = existing ?? {
		backend,
		agent: BACKENDS[backend].label,
		toolCallId: clean(update.toolCallId, 256),
		title: clean(update.title ?? update.toolCallId, 400),
		kind: update.kind ?? "other",
		status: update.status ?? "in_progress",
		locations: [],
		diffs: [],
	};
	const locations = update.locations !== undefined && update.locations !== null
		? extractLocations(update.locations)
		: base.locations;
	const hasNewContent = update.content !== undefined && update.content !== null;
	const hasNewRawOutput = update.rawOutput !== undefined && update.rawOutput !== null;
	const extracted = hasNewContent || hasNewRawOutput
		? extractContent(hasNewContent ? update.content : undefined, hasNewRawOutput ? update.rawOutput : undefined)
		: undefined;
	const diffs = extracted && extracted.diffs.length ? extracted.diffs : base.diffs;
	const output = extracted?.output ?? base.output;
	const input = update.rawInput !== undefined && update.rawInput !== null
		? extractInputMetadata(update.rawInput, locations, diffs)
		: extractInputMetadata(undefined, locations, diffs, base);
	return {
		backend: base.backend,
		agent: base.agent,
		toolCallId: base.toolCallId,
		title: update.title ? clean(update.title, 400) : base.title,
		kind: update.kind ?? base.kind,
		status: update.status ?? base.status,
		locations,
		...input,
		...(output ? { output } : {}),
		diffs,
	};
}

export function buildPlanRecord(backend: Backend, entries: readonly PlanEntry[]): AcpPlanRecord {
	return {
		backend,
		agent: BACKENDS[backend].label,
		entries: entries.slice(0, MAX_PLAN_ENTRIES).map((entry) => ({
			content: clean(entry.content, 500),
			status: clean(entry.status, 64),
			...(entry.priority ? { priority: clean(entry.priority, 64) } : {}),
		})),
	};
}

export function inferToolPresentation(record: AcpToolRecord, cwd?: string): ToolPresentation {
	const relPath = record.path ? displayPath(record.path, cwd) : undefined;
	const lineRange = relPath ? formatLineSuffix(record.line, record.limit) : "";
	const titleLower = record.title.toLowerCase();

	if (record.kind === "execute" || record.command) {
		const cmd = record.command ?? stripTitlePrefix(record.title, /^(?:run|exec(?:ute)?|bash|shell|terminal)\s*:?\s*/iu);
		const target = cmd || record.title;
		return {
			piTool: "bash",
			label: "$",
			target,
			workingSummary: `$ ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "read") {
		const target = relPath ? `${relPath}${lineRange}` : stripTitlePrefix(record.title, /^read(?:\s+file)?\s*:?\s*/iu) || record.title;
		return {
			piTool: "read",
			label: "read",
			target,
			workingSummary: `read ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "edit") {
		const isNewFile = record.diffs.length > 0 && record.diffs.every((diff) => diff.oldText === undefined);
		const piTool: PiNativeToolKind = isNewFile || /^write\b|^create\b/iu.test(titleLower) ? "write" : "edit";
		const target = relPath ?? (record.diffs[0]?.path ? displayPath(record.diffs[0].path, cwd) : stripTitlePrefix(record.title, /^(?:edit|write|create|update|modify)\s*(?:file)?\s*:?\s*/iu) || record.title);
		return {
			piTool,
			label: piTool,
			target,
			workingSummary: `${piTool} ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "delete" || record.kind === "move") {
		const target = relPath ?? record.title;
		return {
			piTool: record.kind,
			label: record.kind,
			target,
			workingSummary: `${record.kind} ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "search") {
		const isFind = /\b(?:glob|find|files?|list|ls)\b/iu.test(titleLower) && !record.pattern;
		const isLs = /\b(?:list\s+dir|ls|directory)\b/iu.test(titleLower) && !record.pattern;
		const piTool: PiNativeToolKind = isLs ? "ls" : isFind ? "find" : "grep";
		const targetParts = [
			record.pattern ? `/${record.pattern}/` : undefined,
			relPath ? (record.pattern ? `in ${relPath}` : relPath) : undefined,
		].filter(Boolean);
		const target = targetParts.length ? targetParts.join(" ") : stripTitlePrefix(record.title, /^(?:search|grep|find|glob|list)\s*:?\s*/iu) || record.title;
		return {
			piTool,
			label: piTool,
			target,
			workingSummary: `${piTool} ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "fetch" || record.url) {
		const target = record.url ?? (stripTitlePrefix(record.title, /^(?:fetch|web|http)\s*:?\s*/iu) || record.title);
		return {
			piTool: "fetch",
			label: "fetch",
			target,
			workingSummary: `fetch ${truncateInline(target, 60)}`,
		};
	}

	if (record.kind === "switch_mode") {
		const target = stripTitlePrefix(record.title, /^(?:switch\s+mode|mode)\s*:?\s*/iu) || record.title;
		return {
			piTool: "mode",
			label: "mode",
			target,
			workingSummary: `mode ${truncateInline(target, 60)}`,
		};
	}

	const fallbackTarget = relPath ?? record.argsPreview;
	return {
		piTool: "tool",
		label: record.title,
		...(fallbackTarget && fallbackTarget !== record.title ? { target: fallbackTarget } : {}),
		workingSummary: truncateInline(fallbackTarget && fallbackTarget !== record.title ? `${record.title} ${fallbackTarget}` : record.title, 60),
	};
}

export function extractPermissionSummary(call: RequestPermissionRequest["toolCall"], backend: Backend, cwd?: string): PermissionSummary {
	const label = BACKENDS[backend].label;
	const locations = extractLocations(call.locations);
	const extracted = extractContent(call.content, undefined);
	const input = extractInputMetadata(call.rawInput, locations, extracted.diffs);
	const heading = clean(call.title ?? `${label} requests permission`, 300);
	const relPath = input.path ? displayPath(input.path, cwd) : undefined;
	const target = input.command ?? relPath ?? input.url ?? input.pattern ?? input.argsPreview;
	const summary = target && !heading.includes(target) ? `${heading} — ${truncateInline(target, 120)}` : heading;
	const detailParts: string[] = [];
	if (call.kind) detailParts.push(`kind: ${call.kind}`);
	if (input.command) detailParts.push(`command: ${redact(input.command)}`);
	if (relPath) detailParts.push(`path: ${relPath}${formatLineSuffix(input.line, input.limit)}`);
	if (input.url) detailParts.push(`url: ${redact(input.url)}`);
	if (extracted.diffs.length) detailParts.push(`diffs: ${extracted.diffs.map((d) => displayPath(d.path, cwd)).join(", ")}`);
	if (call.rawInput !== undefined && !input.command && !relPath && !input.url) {
		const raw = redact(clean(safeJson(call.rawInput), 2_000));
		if (raw && raw !== "{}") detailParts.push(raw);
	}
	return {
		heading,
		...(call.kind ? { kind: call.kind } : {}),
		...(target ? { target: redact(target) } : {}),
		summary: redact(summary),
		...(detailParts.length ? { details: detailParts.join("\n").slice(0, 4_000) } : {}),
	};
}

export function displayPath(rawPath: string, cwd?: string): string {
	const cleaned = clean(rawPath, 1_024);
	if (!cwd || !path.isAbsolute(cleaned)) return cleaned;
	const rel = path.relative(cwd, cleaned);
	if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
	return cleaned;
}

export function formatLineSuffix(line?: number, limit?: number): string {
	if (line === undefined || !Number.isFinite(line) || line <= 0) return "";
	if (limit !== undefined && Number.isFinite(limit) && limit > 0) return `:${line}-${line + limit - 1}`;
	return `:${line}`;
}

function extractLocations(locations: readonly ToolCallLocation[] | null | undefined): AcpToolLocation[] {
	if (!Array.isArray(locations)) return [];
	const output: AcpToolLocation[] = [];
	for (const loc of locations.slice(0, MAX_LOCATIONS)) {
		if (!loc || typeof loc.path !== "string" || !loc.path.trim()) continue;
		output.push({
			path: clean(loc.path, 1_024),
			...(typeof loc.line === "number" && Number.isSafeInteger(loc.line) && loc.line > 0 ? { line: loc.line } : {}),
		});
	}
	return output;
}

function extractContent(content: readonly ToolCallContent[] | null | undefined, rawOutput: unknown): { output?: string; diffs: AcpToolDiff[] } {
	const diffs: AcpToolDiff[] = [];
	const textChunks: string[] = [];
	if (Array.isArray(content)) {
		for (const item of content) {
			if (!item || typeof item !== "object") continue;
			if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string" && diffs.length < MAX_DIFFS) {
				diffs.push({
					path: clean(item.path, 1_024),
					...(typeof item.oldText === "string" ? { oldText: item.oldText.slice(0, MAX_DIFF_CHARS) } : {}),
					newText: item.newText.slice(0, MAX_DIFF_CHARS),
				});
			} else if (item.type === "content" && item.content?.type === "text" && typeof item.content.text === "string") {
				const text = redact(cleanMultiline(item.content.text));
				if (text) textChunks.push(text);
			}
		}
	}
	if (!textChunks.length && rawOutput !== undefined && rawOutput !== null) {
		const fallback = extractRawOutputText(rawOutput);
		if (fallback) textChunks.push(redact(cleanMultiline(fallback)));
	}
	const combined = textChunks.join("\n").trim();
	return {
		...(combined ? { output: combined.slice(0, MAX_OUTPUT_CHARS) } : {}),
		diffs,
	};
}

function extractRawOutputText(rawOutput: unknown): string | undefined {
	if (typeof rawOutput === "string") return rawOutput;
	const record = asRecord(rawOutput);
	if (!record) return undefined;
	const parts: string[] = [];
	for (const key of ["output", "stdout", "stderr", "text", "content", "result", "error", "message"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) parts.push(value);
	}
	return parts.length ? parts.join("\n") : undefined;
}

function extractInputMetadata(
	rawInput: unknown,
	locations: readonly AcpToolLocation[],
	diffs: readonly AcpToolDiff[],
	existing?: AcpToolRecord,
): Pick<AcpToolRecord, "command" | "path" | "line" | "limit" | "pattern" | "url" | "argsPreview"> {
	const record = asRecord(rawInput);
	const command = firstString(record, ["command", "cmd", "shellCommand", "script"]) ?? existing?.command;
	const filePath = firstString(record, ["path", "file_path", "filePath", "target_file", "targetFile", "file", "directory", "dir"])
		?? locations[0]?.path
		?? diffs[0]?.path
		?? existing?.path;
	const line = firstPositiveInt(record, ["offset", "line", "startLine", "start_line"]) ?? locations[0]?.line ?? existing?.line;
	const limit = firstPositiveInt(record, ["limit", "maxLines", "max_lines"]) ?? existing?.limit;
	const pattern = firstString(record, ["pattern", "query", "regex", "glob", "searchTerm", "search_term"]) ?? existing?.pattern;
	const url = firstString(record, ["url", "uri", "href"]) ?? existing?.url;
	const argsPreview = record && !command && !filePath && !pattern && !url
		? formatCompactArgs(record)
		: existing?.argsPreview;
	return {
		...(command ? { command: redact(clean(command, 1_000)) } : {}),
		...(filePath ? { path: clean(filePath, 1_024) } : {}),
		...(line !== undefined ? { line } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(pattern ? { pattern: clean(pattern, 400) } : {}),
		...(url ? { url: redact(clean(url, 1_000)) } : {}),
		...(argsPreview ? { argsPreview } : {}),
	};
}

function formatCompactArgs(record: Record<string, unknown>): string | undefined {
	const entries = Object.entries(record).filter(([, value]) => value !== undefined && value !== null).slice(0, 4);
	if (!entries.length) return undefined;
	const pairs = entries.map(([key, value]) => {
		const rendered = typeof value === "string" ? JSON.stringify(truncateInline(clean(value, 80), 80)) : truncateInline(safeJson(value), 80);
		return `${key}=${rendered}`;
	});
	return redact(truncateInline(pairs.join(" "), 120));
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!record) return undefined;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function firstPositiveInt(record: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
	if (!record) return undefined;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	}
	return undefined;
}

function stripTitlePrefix(title: string, prefix: RegExp): string {
	return title.replace(prefix, "").trim();
}

function truncateInline(text: string, max: number): string {
	const single = text.replace(/\s+/gu, " ").trim();
	return single.length <= max ? single : `${single.slice(0, Math.max(0, max - 3))}...`;
}

function safeJson(value: unknown): string {
	try { return JSON.stringify(value) ?? String(value); }
	catch { return String(value); }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function clean(value: string, max: number): string {
	return value
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
		.replace(/[\u0000-\u001f\u007f]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, max);
}

function cleanMultiline(value: string): string {
	return value
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
		.replace(/\r/gu, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}
