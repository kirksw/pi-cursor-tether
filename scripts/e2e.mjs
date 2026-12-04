import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const fixture = args.includes("--fixture");
const cursor = args.includes("--cursor");
if (args.some((arg) => arg !== "--fixture" && arg !== "--cursor") || args.length !== Number(fixture) + Number(cursor) || (cursor && !fixture)) {
  console.error("Usage: nix run .#smoke  (requires an existing Grok Build login)");
  process.exit(2);
}

const root = new URL("../", import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), "pi-grok-tether-e2e-"));
const env = { ...process.env, PI_CODING_AGENT_DIR: join(temporary, "pi"), PI_OFFLINE: "1" };
const cwd = join(temporary, "workspace");
const backend = cursor ? "cursor-tether" : "grok-tether";
const expected = fixture ? `PI_READ_CANARY_${randomUUID()}` : "GROK_TETHER_SMOKE_OK";

try {
  mkdirSync(cwd);
  mkdirSync(join(env.PI_CODING_AGENT_DIR, backend), { recursive: true });
  writeFileSync(join(env.PI_CODING_AGENT_DIR, backend, "config.json"),
    JSON.stringify({ permissions: "prompt", piTools: fixture }));

  if (fixture) {
    writeFileSync(join(cwd, "canary.txt"), expected);
    // The executable shim exercises the same binary discovery and ACP spawn as live Grok.
    const grok = join(temporary, "grok-fixture");
    const module = new URL("test/fixtures/fake-grok.mjs", root).href;
    writeFileSync(grok, `#!${process.execPath}
const command = process.argv[2];
if (command === "--version") console.log("fixture-1");
else if (${cursor} && command === "status") console.log("Logged in");
else if (${cursor ? 'command === "acp" && process.argv.length === 3' : 'command === "agent" && process.argv.slice(3).join(" ") === "--no-leader stdio"'}) {
  process.argv[2] = ${JSON.stringify(cursor ? "e2e-cursor" : "e2e-tool")};
  import(${JSON.stringify(module)}).catch(error => { console.error(error); process.exitCode = 1; });
} else process.exitCode = 1;
`);
    chmodSync(grok, 0o700);
    env[cursor ? "PI_CURSOR_TETHER_COMMAND" : "PI_GROK_TETHER_COMMAND"] = grok;
    delete env.CURSOR_API_KEY;
    delete env.CURSOR_AUTH_TOKEN;
    delete env.XAI_API_KEY;
  }

  const pi = (relative) => fileURLToPath(new URL(relative, root));
  const result = spawnSync(process.execPath, [
    pi("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
    "--no-session", ...(fixture ? ["--tools", "read"] : ["--no-tools"]), "--offline", "-e", pi("extensions/index.ts"),
    "--model", `${backend}/default`, "--system-prompt", "Reply with the requested text only.", "-p",
    fixture ? "Read canary.txt and reply with its contents." : `Reply with only the exact text ${expected}. Do not use any tools.`,
  ], { cwd, env, encoding: "utf8", timeout: fixture ? 20_000 : 90_000, killSignal: "SIGINT" });
  const notificationError = fixture && result.stderr?.includes("Error handling notification");
  if (result.error || result.status !== 0 || notificationError || !result.stdout?.split(/\r?\n/u).some((line) => line.trim() === expected)) {
    console.error(fixture ? [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n") :
      "Live smoke failed. Check your login with `nix run .#grok -- login`, then retry.");
    process.exitCode = 1;
  } else console.log(`Pi -> ${cursor ? "Cursor" : "Grok"} ACP -> Pi: ${fixture ? "offline fixture" : "live response"} passed.`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
