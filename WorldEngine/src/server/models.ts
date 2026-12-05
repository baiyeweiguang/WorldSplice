import { join, resolve } from "node:path";
import { piSdkUrl } from "./pi-sdk.ts";
import { modelEnvironment } from "./model-profile.ts";
import type { RpcClient } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";

export interface Choice {
  provider: string;
  id: string;
}
export function parseChoice(value: unknown): Choice {
  const v = value as Choice | null;
  if (
    !v ||
    typeof v.provider !== "string" ||
    typeof v.id !== "string" ||
    !v.provider ||
    !v.id ||
    v.provider.length > 256 ||
    v.id.length > 512
  )
    throw Error("Invalid model");
  return { provider: v.provider, id: v.id };
}
// Run Pi outside any world. Return only identifiers and display names, never model config or headers.
export async function modelCard(choice?: Choice) {
  const bundle = resolve(import.meta.dirname, "../../../WorldAgent/pi/packages/coding-agent/dist/bundle");
  const sdk = (await import(await piSdkUrl(join(bundle, "index.js")))) as { RpcClient: typeof RpcClient };
  const env = modelEnvironment();
  const client = new sdk.RpcClient({
    cliPath: join(bundle, "cli.js"),
    cwd: env.PI_CODING_AGENT_DIR,
    env,
    args: [
      // Login refreshes the provider catalog. Keep it stable through list → set in this process.
      "--offline",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-tools",
      "--no-mcp",
      "--no-themes",
      "--no-prompt-templates",
    ],
  });
  try {
    await client.start();
    const models = (await client.getAvailableModels()).map((m) => ({
      provider: m.provider,
      id: m.id,
      name: "name" in m && typeof m.name === "string" ? m.name : m.id,
    }));
    if (choice) {
      if (!models.some((m) => m.provider === choice.provider && m.id === choice.id))
        throw Error("Model not available");
      await client.setModel(choice.provider, choice.id);
    }
    const state = await client.getState().catch(() => undefined);
    const current = models.find((m) => m.provider === state?.model?.provider && m.id === state.model.id);
    if (choice && (choice.id !== current?.id || choice.provider !== current?.provider))
      throw Error("Selection failed");
    return { models: current ? [current, ...models.filter((model) => model !== current)] : models, current };
  } finally {
    await client.stop();
  }
}
