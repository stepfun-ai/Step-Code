/** Business endpoints shared by Step consumers. */
const PROD_PLATFORM_CN = "https://platform.stepfun.com";

export const STEP_BUSINESS_ENVIRONMENTS = {
	prod: {
		STEPCODE_DEVCENTER_AUTH_CN_URL: PROD_PLATFORM_CN,
		STEPCODE_DEVCENTER_AUTH_OVERSEA_URL: "https://platform.stepfun.ai",
		STEPCODE_PLATFORM_AUTH_URL: PROD_PLATFORM_CN,
		STEPCODE_STEP_PLAN_API_URL: "https://api.stepfun.com/step_plan",
		STEPCODE_STEP_PLAN_API_OVERSEA_URL: "https://api.stepfun.ai/step_plan",
		STEPCODE_PLATFORM_API_URL: "https://api.stepfun.com/v1",
		STEPCODE_PLATFORM_API_OVERSEA_URL: "https://api.stepfun.ai/v1",
		STEPCODE_SEARCH_WEB_CN_PLAN_URL: "https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp",
		STEPCODE_SEARCH_WEB_CN_APIKEY_URL: "https://api.stepfun.com/v1/mcp/web_search/mcp",
		STEPCODE_SEARCH_WEB_OVERSEA_PLAN_URL: "https://api.stepfun.ai/step_plan/v1/mcp/web_search/mcp",
		STEPCODE_SEARCH_WEB_OVERSEA_APIKEY_URL: "https://api.stepfun.ai/v1/mcp/web_search/mcp",
	},
} as const;

/** Resolve a Step endpoint from environment overrides or the public production default. */
export function resolveStepBusinessUrl(
	key: keyof typeof STEP_BUSINESS_ENVIRONMENTS.prod,
	env: Record<string, string | undefined> = process.env,
): string {
	return env[key]?.trim() || STEP_BUSINESS_ENVIRONMENTS.prod[key];
}
