import { join } from "node:path";
import { applyHttpProxySettings, configureHttpDispatcher } from "./http-dispatcher.ts";
import { ModelRuntime } from "./model-runtime.ts";
import { SettingsManager } from "./settings-manager.ts";

/** Initialize authentication in a dedicated process using the current Pi profile. */
export async function createLoginServices(cwd: string, agentDir: string) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		signal: AbortSignal.timeout(15_000),
	});
	return { settingsManager, modelRuntime };
}
