import { describe, expect, it } from "vitest";
import { redact } from "../src/acp/errors.js";

describe("error redaction", () => {
	it("redacts JSON-quoted secrets, bearer headers, and env vars", () => {
		const input = '{"api_key": "xai-secret-1", "authorization": "Bearer tok-2", "access_token": "acc-3"} XAI_API_KEY="env-4"';
		const output = redact(input);
		expect(output).not.toContain("xai-secret-1");
		expect(output).not.toContain("tok-2");
		expect(output).not.toContain("acc-3");
		expect(output).not.toContain("env-4");
	});

	it("redacts query codes by default while preserving login codes when requested", () => {
		const url = "https://auth.example/login?code=ABCD-1234&access_token=secret-tok";
		expect(redact(url)).toContain("code=[redacted]");
		expect(redact(url)).toContain("access_token=[redacted]");
		const login = redact(url, { preserveLoginCodes: true });
		expect(login).toContain("code=ABCD-1234");
		expect(login).toContain("access_token=[redacted]");
	});
});
