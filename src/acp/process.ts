import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import type { PermissionMode } from "../config.js";
import { type Backend } from "../constants.js";
import { GrokAcpError, redact } from "./errors.js";

const STDERR_LIMIT = 16 * 1024;
const KILL_GRACE_MS = 1_500;
let nextGeneration = 1;
let discoveredGrokCommand: string | undefined;
let discoveredGrokVersion: string | undefined;
let discoveredCursorCommand: string | undefined;
let discoveredCursorVersion: string | undefined;

export interface GrokProcessOptions {
	backend?: Backend;
	permissionMode?: PermissionMode;
	cwd: string;
	command?: string;
	args?: string[];
	env?: NodeJS.ProcessEnv;
}

export interface ProcessExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderrTail: string;
}

export function resolveGrokCommand(): string {
	const configured = process.env.PI_GROK_TETHER_COMMAND?.trim();
	if (configured) return configured;
	if (discoveredGrokCommand) return discoveredGrokCommand;
	for (const command of ["grok"]) {
		const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
		if (!result.error && result.status === 0) {
			discoveredGrokCommand = command;
			discoveredGrokVersion = result.stdout.trim() || result.stderr.trim() || undefined;
			return command;
		}
	}
	throw new GrokAcpError(
		"spawn",
		"Grok Build was not found. Install it from https://docs.x.ai/build/overview and run grok login.",
	);
}

export function grokVersion(command = resolveGrokCommand()): string | undefined {
	// The discovery probe already queried this version. Reuse it once for the
	// startup cache lookup; subsequent calls (doctor/refresh) query it afresh.
	if (command === discoveredGrokCommand && discoveredGrokVersion) {
		const version = discoveredGrokVersion;
		discoveredGrokVersion = undefined;
		return version;
	}
	const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
	return result.status === 0 ? result.stdout.trim() || result.stderr.trim() || undefined : undefined;
}

export function resolveCursorCommand(): string {
	const configured = process.env.PI_CURSOR_TETHER_COMMAND?.trim();
	if (configured) return configured;
	if (discoveredCursorCommand) return discoveredCursorCommand;
	const command = "cursor-agent";
	const version = cliVersion(command);
	if (version) {
		discoveredCursorCommand = command;
		discoveredCursorVersion = version;
		return command;
	}
	throw new GrokAcpError("spawn", "Cursor Agent was not found. Install the legacy Cursor CLI or use the Nix launcher.");
}

export function cursorVersion(command = resolveCursorCommand()): string | undefined {
	if (command === discoveredCursorCommand && discoveredCursorVersion) {
		const version = discoveredCursorVersion;
		discoveredCursorVersion = undefined;
		return version;
	}
	return cliVersion(command);
}

export function cliVersion(command: string): string | undefined {
	const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
	return result.status === 0 ? result.stdout.trim() || result.stderr.trim() || undefined : undefined;
}

export function resolveBackendCommand(backend: Backend): string {
	return backend === "cursor" ? resolveCursorCommand() : resolveGrokCommand();
}

export function backendVersion(backend: Backend): string | undefined {
	return backend === "cursor" ? cursorVersion() : grokVersion();
}

export class GrokProcess {
	readonly generation = nextGeneration++;
	readonly child: ChildProcessWithoutNullStreams;
	readonly input: ReadableStream<Uint8Array>;
	readonly output: WritableStream<Uint8Array>;
	readonly exited: Promise<ProcessExit>;
	readonly command: string;
	readonly args: string[];
	private stderr = "";
	private ignoredStdoutNoise = 0;
	private settled = false;
	private closing?: Promise<void>;

	constructor(options: GrokProcessOptions) {
		const backend = options.backend ?? "grok";
		this.command = options.command ?? resolveBackendCommand(backend);
		const cursorFlags = options.permissionMode === "auto-review" ? ["--auto-review"] : options.permissionMode === "full-access" ? ["--force"] : [];
		this.args = options.args ?? (backend === "cursor" ? [...cursorFlags, "acp"] : ["agent", "--no-leader", "stdio"]);
		let resolveExit!: (exit: ProcessExit) => void;
		this.exited = new Promise((resolve) => { resolveExit = resolve; });

		const child = spawn(this.command, this.args, {
			cwd: path.resolve(options.cwd),
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		this.child = child;
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.stderr = redact((this.stderr + chunk).slice(-STDERR_LIMIT));
		});
		child.once("error", (cause) => this.finish(resolveExit, null, null, `spawn failed: ${cause.message}`));
		child.once("close", (code, signal) => this.finish(resolveExit, code, signal, this.stderr));
		this.input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		this.output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
	}

	get pid(): number | undefined { return this.child.pid; }
	get stderrTail(): string { return this.stderr; }
	get ignoredStdoutNoiseLines(): number { return this.ignoredStdoutNoise; }
	recordCompatibilityNoise(): void { this.ignoredStdoutNoise += 1; }
	get alive(): boolean { return !this.settled && this.child.exitCode === null; }

	async close(): Promise<void> {
		this.closing ??= this.closeOnce();
		return this.closing;
	}

	private async closeOnce(): Promise<void> {
		if (!this.alive) return;
		this.signal("SIGTERM");
		const exited = await Promise.race([this.exited.then(() => true), delay(KILL_GRACE_MS).then(() => false)]);
		if (!exited && this.alive) {
			this.signal("SIGKILL");
			await Promise.race([this.exited, delay(KILL_GRACE_MS)]);
		}
	}

	private signal(signal: NodeJS.Signals): void {
		try {
			if (process.platform === "win32" && this.child.pid) {
				const args = ["/PID", String(this.child.pid), "/T"];
				if (signal === "SIGKILL") args.push("/F");
				spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
				return;
			}
			if (this.child.pid) process.kill(-this.child.pid, signal);
			else this.child.kill(signal);
		} catch { /* already exited */ }
	}

	private finish(resolve: (exit: ProcessExit) => void, code: number | null, signal: NodeJS.Signals | null, stderr: string): void {
		if (this.settled) return;
		this.settled = true;
		resolve({ code, signal, stderrTail: redact(stderr) });
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}
