import { spawn } from "node:child_process";
import { GrokAcpError, redact } from "./errors.js";
import { BACKENDS, type Backend } from "../constants.js";
import { resolveBackendCommand, resolveGrokCommand } from "./process.js";

export async function loginGrok(signal?: AbortSignal, onProgress?: (message: string) => void, command = resolveGrokCommand()): Promise<void> {
	await loginBackend("grok", signal, onProgress, command);
}

export async function cursorSignedIn(command: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<boolean> {
	if (env?.CURSOR_API_KEY || env?.CURSOR_AUTH_TOKEN || (!env && (process.env.CURSOR_API_KEY || process.env.CURSOR_AUTH_TOKEN))) return true;
	const result = await run(command, ["status"], signal, 10_000, undefined, env);
	return result.code === 0 && !/not\s+(?:logged|authenticated)|logged\s+out/iu.test(result.output);
}

export async function loginBackend(backend: Backend, signal?: AbortSignal, onProgress?: (message: string) => void, command = resolveBackendCommand(backend)): Promise<void> {
	const result = await run(command, backend === "cursor" ? ["login"] : ["login", "--device-auth"], signal, 5 * 60_000, onProgress);
	if (result.code !== 0) throw new GrokAcpError("auth", `${BACKENDS[backend].label} login failed${result.output ? `: ${redact(result.output)}` : ""}`);
}

async function run(command: string, args: string[], signal?: AbortSignal, timeoutMs = 30_000, onProgress?: (line: string) => void, env = process.env): Promise<{ code: number | null; output: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
		let output = "";
		let settled = false;
		const emitLine = (raw: string) => {
			const cleaned = stripAnsi(raw).trim();
			if (cleaned) onProgress?.(redact(cleaned, { preserveLoginCodes: true }));
		};
		const createConsumer = () => {
			let pending = "";
			return {
				push(chunk: Buffer | string) {
					const text = chunk.toString();
					output = (output + text).slice(-16_384);
					pending += text;
					const lines = pending.split(/\r?\n/u);
					pending = lines.pop() ?? "";
					for (const line of lines) emitLine(line);
				},
				flush() {
					if (pending) {
						emitLine(pending);
						pending = "";
					}
				},
			};
		};
		const stdoutConsumer = createConsumer();
		const stderrConsumer = createConsumer();
		child.stdout.on("data", (chunk: Buffer | string) => stdoutConsumer.push(chunk));
		child.stderr.on("data", (chunk: Buffer | string) => stderrConsumer.push(chunk));
		const terminate = () => {
			try { child.kill("SIGTERM"); } catch { /* already exited */ }
			const killTimer = setTimeout(() => { try { if (child.exitCode === null) child.kill("SIGKILL"); } catch { /* already exited */ } }, 1_500);
			killTimer.unref?.();
		};
		const finish = (callback: () => void) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); callback(); };
		const abort = () => { terminate(); finish(() => reject(new GrokAcpError("aborted", "CLI command was cancelled"))); };
		const timer = setTimeout(() => { terminate(); finish(() => reject(new GrokAcpError("timeout", "CLI command timed out"))); }, timeoutMs);
		timer.unref?.();
		if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
		child.once("error", (error) => finish(() => reject(new GrokAcpError("spawn", `Failed to launch CLI: ${error.message}`))));
		child.once("close", (code) => {
			stdoutConsumer.flush();
			stderrConsumer.flush();
			finish(() => resolve({ code, output: output.trim() }));
		});
	});
}

function stripAnsi(value: string): string {
	return value
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}
