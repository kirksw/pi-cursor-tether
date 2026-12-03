import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const fixture = args.includes("--fixture");
if (args.length !== 0 && (args.length !== 1 || !fixture)) {
  console.error("Usage: nix run .#smoke  (requires an existing Cursor CLI login)");
  process.exit(2);
}

const root = new URL("../", import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), "pi-cursor-tether-e2e-"));
const env = { ...process.env, PI_CODING_AGENT_DIR: join(temporary, "pi"), PI_OFFLINE: "1" };
const cwd = join(temporary, "workspace");
const expected = fixture ? `PI_READ_CANARY_${randomUUID()}` : "CURSOR_TETHER_SMOKE_OK";

try {
  mkdirSync(cwd);
  mkdirSync(join(env.PI_CODING_AGENT_DIR, "cursor-tether"), { recursive: true });
  writeFileSync(join(env.PI_CODING_AGENT_DIR, "cursor-tether", "config.json"),
    JSON.stringify({ permissions: "prompt", mode: "ask", piTools: fixture }));

  if (fixture) {
    writeFileSync(join(cwd, "canary.txt"), expected);
    // The executable shim exercises the same binary discovery and ACP spawn as live Cursor.
    const cursor = join(temporary, "cursor-fixture");
    const module = new URL("test/fixtures/fake-cursor-agent.mjs", root).href;
    writeFileSync(cursor, `#!${process.execPath}
const command = process.argv[2];
if (command === "--version") console.log("fixture-1");
else if (command === "status") console.log("Authenticated fixture");
else if (command === "acp") {
  process.argv[2] = "e2e-tool";
  import(${JSON.stringify(module)}).catch(error => { console.error(error); process.exitCode = 1; });
} else process.exitCode = 1;
`);
    chmodSync(cursor, 0o700);
    env.PI_CURSOR_TETHER_COMMAND = cursor;
    delete env.CURSOR_API_KEY;
    delete env.CURSOR_AUTH_TOKEN;
  }

  const pi = (relative) => fileURLToPath(new URL(relative, root));
  const result = spawnSync(process.execPath, [
    pi("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
    "--no-session", ...(fixture ? ["--tools", "read"] : ["--no-tools"]), "--offline", "-e", pi("extensions/index.ts"),
    "--model", "cursor-tether/default", "--system-prompt", "Reply with the requested text only.", "-p",
    fixture ? "Read canary.txt and reply with its contents." : `Reply with only the exact text ${expected}. Do not use any tools.`,
  ], { cwd, env, encoding: "utf8", timeout: fixture ? 20_000 : 90_000, killSignal: "SIGINT" });
  if (result.error || result.status !== 0 || !result.stdout?.split(/\r?\n/u).some((line) => line.trim() === expected)) {
    console.error(fixture ? [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n") :
      "Live smoke failed. Check `cursor-agent status` and run `nix run . --` for interactive diagnostics.");
    process.exitCode = 1;
  } else console.log(`Pi -> Cursor ACP -> Pi: ${fixture ? "offline fixture" : "live response"} passed.`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
