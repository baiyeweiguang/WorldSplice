import { join } from "node:path";
import { recordsRoot } from "../world-library.ts";
import { modelEnvironment } from "./model-profile.ts";
import { resources } from "./paths.ts";
import { piSdkUrl } from "./pi-sdk.ts";
import { referencePrompt, type PreparedReference } from "./reference-request.ts";
import type { createWorldWorkspace, prepareWorldTools } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";

async function workspaceSdk(project: string) {
  const path = join(resources(project), "WorldAgent/pi/packages/coding-agent/dist/bundle/index.js");
  return import(await piSdkUrl(path)) as Promise<{ createWorldWorkspace: typeof createWorldWorkspace; prepareWorldTools: typeof prepareWorldTools }>;
}

export async function createWorld(project: string, input: { folderName?: string; description: string; reference?: PreparedReference },
  signal: AbortSignal, parent: string, opening: "chat" | "terminal") {
  Object.assign(process.env, modelEnvironment());
  const reference = input.reference && { ...input.reference, prompt: referencePrompt(input.reference, "create") };
  const sdk = await workspaceSdk(project);
  return sdk.createWorldWorkspace({ project, resources: resources(project) }, recordsRoot(project, parent), { ...input, reference }, signal, parent, opening);
}

export async function prepareWorldAgent(project: string, workspace: string, records: string, signal: AbortSignal) {
  return (await workspaceSdk(project)).prepareWorldTools(project, resources(project), workspace, records, signal);
}
