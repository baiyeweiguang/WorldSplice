import { join } from "node:path";
import { recordsRoot } from "../world-library.ts";
import { modelEnvironment } from "./model-profile.ts";
import { resources } from "./paths.ts";
import { piSdkUrl } from "./pi-sdk.ts";
import type { UploadedFile } from "./message-body.ts";
import type { createWorldWorkspace, deliverMessage, prepareWorldTools } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";

async function workspaceSdk(project: string) {
  const path = join(resources(project), "WorldAgent/pi/packages/coding-agent/dist/bundle/index.js");
  return import(await piSdkUrl(path)) as Promise<{ deliverMessage: typeof deliverMessage; createWorldWorkspace: typeof createWorldWorkspace; prepareWorldTools: typeof prepareWorldTools }>;
}

export async function createWorld(project: string, input: { folderName?: string; description: string; attachment?: UploadedFile },
  signal: AbortSignal, parent: string, opening: "chat" | "terminal") {
  Object.assign(process.env, modelEnvironment());
  const sdk = await workspaceSdk(project);
  return sdk.createWorldWorkspace({ project, resources: resources(project) }, recordsRoot(project, parent), input, signal, parent, opening);
}

export async function prepareWorldAgent(project: string, workspace: string, records: string, signal: AbortSignal) {
  return (await workspaceSdk(project)).prepareWorldTools(project, resources(project), workspace, records, signal);
}

export async function chatMessage(project: string, workspace: string, message: string, attachment?: UploadedFile) {
  return attachment ? (await workspaceSdk(project)).deliverMessage(workspace, message, attachment) : message;
}
