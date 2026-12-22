import { type MainOptions, runAcpMode, STEPCODE_VERSION } from "@step-harness/coding-agent";

/**
 * `--mode acp`: standard ACP v1 stdio server.
 *
 * The ACP host owns per-session runtimes through coding-agent's
 * `runAcpMode`; this shell only injects the product version and the runtime
 * factory prepared by `prepareMain`.
 */
export function createAcpMode(): NonNullable<MainOptions["acpModeFactory"]> {
	return async (context) => {
		await runAcpMode({ ...context, version: STEPCODE_VERSION.value });
	};
}
