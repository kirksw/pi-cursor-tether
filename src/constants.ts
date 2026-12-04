import packageJson from "../package.json" with { type: "json" };

export const PACKAGE_VERSION = packageJson.version;
export const PROVIDER_ID = "grok-tether";
export const API_ID = "grok-tether";
export const MANAGED_AUTH_MARKER = "grok-cli-managed";

export const PERMISSION_TOOL_NAME = "grok_tether_permission";
export const CURSOR_PERMISSION_TOOL_NAME = "cursor_tether_permission";
export const BACKENDS = {
	grok: { id: "grok-tether", label: "Grok", cli: "Grok Build", command: "grok", apiKey: "XAI_API_KEY", permissionTool: PERMISSION_TOOL_NAME },
	cursor: { id: "cursor-tether", label: "Cursor", cli: "Cursor Agent", command: "cursor-agent", apiKey: "CURSOR_API_KEY", permissionTool: CURSOR_PERMISSION_TOOL_NAME },
} as const;
export type Backend = keyof typeof BACKENDS;

export const INTERACTION_RESULT_KIND = "grok-tether-interaction-result-v1";
