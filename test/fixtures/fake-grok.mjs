import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = process.argv[2] ?? "normal";
const cursor = scenario === "e2e-cursor" || scenario === "cursor-mode";
const modelOnly = scenario === "model-only";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let pending;
let bridge;
let current = { model: "grok-4.6", reasoning_effort: "medium" };
let permissionPolicy;
let authenticated = false;
let mode = "agent";
let setModelCalls = [];
const modelState = { currentModelId: "grok-4.6", availableModels: [{ modelId: "grok-4.6", name: "Grok 4.6" }, { modelId: "test-model", name: "Test Model" }] };
const configOptions = () => [
  ...(cursor ? [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: ["agent", "ask"].map(value => ({ value, name: value })) }] : []),
  ...(modelOnly ? [] : [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current.model, options: modelState.availableModels.map(({ modelId: value, name }) => ({ value, name })) }]),
  { id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.reasoning_effort, options: ["low","medium","high"].map(value => ({ value, name: value })) },
];
for await (const line of rl) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (!("id" in message)) {
    if (message.method === "session/cancel" && pending?.promptId !== undefined) {
      send({ jsonrpc: "2.0", id: pending.promptId, result: { stopReason: "cancelled" } }); pending = undefined;
    }
    continue;
  }
  const { id, method, params } = message;
  if (!method && pending && String(id) === pending.requestId) {
    if (pending.resolvePermission) {
      pending.resolvePermission(message.result);
      pending = undefined;
      continue;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(message.result) } } } });
    send({ jsonrpc: "2.0", id: pending.promptId, result: { stopReason: "end_turn" } }); pending = undefined; continue;
  }
  if (method === "initialize") {
    if (scenario === "initialize-timeout") continue;
    if (scenario === "malformed") { process.stdout.write("not-json\n"); continue; }
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "fake-grok", version: "1" }, authMethods: [{ id: cursor ? "cursor_login" : "cached_token", name: "CLI login" }], _meta: { defaultAuthMethodId: scenario === "signed-out" ? null : "cached_token", modelState: { ...modelState, availableModels: modelState.availableModels.slice(0, 1) } }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: false }, mcpCapabilities: { http: true }, sessionCapabilities: { list: {} } } } });
  } else if (method === "authenticate") {
    if (params.methodId !== (cursor ? "cursor_login" : "cached_token")) throw new Error("Wrong auth method");
    authenticated = true;
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/new") {
    if (!authenticated) { send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }); continue; }
    bridge = params.mcpServers.find(server => server.name === "pi-bridge");
    if (bridge) send({ jsonrpc: "2.0", method: "_x.ai/mcp/servers_updated", params: { mcpServers: [{ name: bridge.name }] } });
    permissionPolicy = params._meta;
    send({ jsonrpc: "2.0", id, result: { sessionId: "fake-session", models: modelState, configOptions: configOptions() } });
  } else if (method === "session/load") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAY_MUST_NOT_APPEAR" } } } });
    send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
  } else if (method === "session/set_config_option") {
    if (params.configId === "mode") mode = params.value;
    else current[params.configId] = params.value; send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
  } else if (method === "session/set_model") {
    current.model = params.modelId;
    setModelCalls.push(params.modelId);
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/prompt") {
    const text = params.prompt.filter(x => x.type === "text").map(x => x.text).join("\n");
    if (scenario === "native-tools") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "ask" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "native-1", title: "Read file", kind: "read", status: "in_progress", locations: [{ path: "src/app.ts", line: 1 }], rawInput: { path: "src/app.ts" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "export const x = 1;" } }] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "plan", entries: [{ content: "Inspect file", status: "completed", priority: "high" }] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done inspecting." } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (scenario === "cursor-mode") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `mode=${mode}` } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (modelOnly) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `model=${current.model};calls=${setModelCalls.join(",")}` } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (scenario === "tool-and-permission" || scenario === "two-tools") {
      const client = new Client({ name: "fixture", version: "1" }, { capabilities: {} });
      const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
        requestInit: { headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])) },
      });
      void (async () => {
        try {
          await client.connect(transport);
          if (scenario === "tool-and-permission") {
            const toolPromise = client.callTool({ name: "pi_echo", arguments: { text: "from-tool" } });
            const permPromise = new Promise((resolve) => {
              pending = { promptId: id, requestId: "perm-batch-1", resolvePermission: resolve };
              setTimeout(() => {
                send({ jsonrpc: "2.0", id: "perm-batch-1", method: "session/request_permission", params: { sessionId: params.sessionId, toolCall: { toolCallId: "tool-batch", title: "Confirm", kind: "execute" }, options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }] } });
              }, 20);
            });
            const [toolResult, permResult] = await Promise.all([toolPromise, permPromise]);
            const toolText = toolResult.content.map(block => block.text ?? "").join("");
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${toolText}|${JSON.stringify(permResult)}` } } } });
          } else {
            const first = await client.callTool({ name: "pi_echo", arguments: { text: "first" } });
            const second = await client.callTool({ name: "pi_echo", arguments: { text: "second" } });
            const combined = [...first.content, ...second.content].map(block => block.text ?? "").join("+");
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: combined } } } });
          }
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        } catch (error) {
          send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
        } finally { await client.close(); }
      })();
      continue;
    }
    if (scenario === "e2e-tool" || scenario === "e2e-cursor") {
      const client = new Client({ name: "fixture", version: "1" }, { capabilities: {} });
      try {
        if (!bridge || (cursor ? mode !== "ask" || permissionPolicy !== undefined : permissionPolicy?.yoloMode !== false || permissionPolicy?.autoMode !== false)) throw new Error("Expected a Pi MCP bridge with automatic approval disabled");
        const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
          requestInit: { headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])) },
        });
        await client.connect(transport);
        const result = await client.callTool({ name: "pi_read", arguments: { path: "canary.txt" } });
        if (result.isError) throw new Error("Pi read failed: " + JSON.stringify(result.content));
        const text = result.content.map(block => block.text ?? "").join("");
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      } catch (error) {
        send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
      } finally { await client.close(); }
      continue;
    }
    if (text.includes("hang")) { pending = { promptId: id, requestId: "none" }; continue; }
    if (text.includes("permission")) {
      pending = { promptId: id, requestId: "permission-1" };
      send({ jsonrpc: "2.0", id: pending.requestId, method: "session/request_permission", params: { sessionId: params.sessionId, toolCall: { toolCallId: "tool-1", title: "Run command", kind: "execute" }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } }); continue;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  } else send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown ${method}` } });
}
