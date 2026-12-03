import packageJson from "../package.json" with { type: "json" };

export const PACKAGE_VERSION = packageJson.version;
export const PROVIDER_ID = "cursor-tether";
export const API_ID = "cursor-tether";
export const MANAGED_AUTH_MARKER = "cursor-cli-managed";

export const PERMISSION_TOOL_NAME = "cursor_tether_permission";
export const QUESTION_TOOL_NAME = "cursor_tether_question";
export const PLAN_TOOL_NAME = "cursor_tether_plan";
export const INTERACTION_RESULT_KIND = "cursor-tether-interaction-result-v1";
