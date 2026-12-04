export type GrokAcpErrorCode =
	| "spawn"
	| "auth"
	| "protocol"
	| "timeout"
	| "aborted"
	| "process_exit"
	| "invalid_input";

export class GrokAcpError extends Error {
	constructor(readonly code: GrokAcpErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "GrokAcpError";
	}
}

export function abortError(): GrokAcpError {
	return new GrokAcpError("aborted", "Grok ACP request was cancelled");
}

export function errorMessage(error: unknown): string {
	return redact(error instanceof Error ? error.message : String(error));
}

export function redact(value: string, options?: { preserveLoginCodes?: boolean }): string {
	const queryKeys = options?.preserveLoginCodes
		? "access_token|refresh_token|api_key|auth_token"
		: "code|access_token|refresh_token|api_key|auth_token";
	return value
		.replace(/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"']+/giu, "$1[redacted]")
		.replace(/((?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token)["']?\s*[:=]\s*["']?)[^\s,"']+/giu, "$1[redacted]")
		.replace(/((?:XAI_API_KEY|CURSOR_API_KEY|CURSOR_AUTH_TOKEN)=["']?)[^\s"']+/gu, "$1[redacted]")
		.replace(new RegExp(`([?&](?:${queryKeys})=)[^&\\s"']+`, "giu"), "$1[redacted]")
		.slice(-16_384);
}
