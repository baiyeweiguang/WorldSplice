import { referenceLinks } from "./link-review.ts";
import { getAgentDir } from "../../config.ts";
import { createEventBus } from "../../core/event-bus.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { prepareWorldTools } from "../../core/world-workspace/toolchain.ts";
import { dirname } from "node:path";
import { createWorkspaceOperations, workspaceShell } from "../../core/tools/workspace-operations.ts";
import worldMemory from "../world-memory/index.ts";
import worldInit from "./index.ts";
import { CHAT_OPENING_PROMPT } from "./prompt.ts";

export interface WorldSessionHost { project: string; resources: string }
export function prepareWorldForChat(cwd: string, description: string, sessions: string, signal: AbortSignal, host?: WorldSessionHost) {
	return runInitCommand(cwd, description, sessions, signal, "chat", host);
}
export function initializeWorldSession(cwd: string, description: string, host: WorldSessionHost, sessions: string, signal: AbortSignal) {
	return runInitCommand(cwd, description, sessions, signal, "terminal", host);
}
async function runInitCommand(cwd: string, description: string, sessions: string, signal: AbortSignal, opening: "chat" | "terminal", host?: WorldSessionHost) {
	const tools = ["read", "write", "edit", workspaceShell];
	const ops = host && createWorkspaceOperations(cwd, host.project, host.resources);
	const prepare = host && (() => prepareWorldTools(host.project, host.resources, cwd, dirname(sessions), signal));
	const eventBus = createEventBus();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		eventBus,
		extensionFactories: [
			(pi) => {
				worldInit(pi, opening, prepare);
				if (opening === "terminal") worldMemory(pi, true);
			},
		],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		resourceLoader: loader,
		sessionManager: SessionManager.create(cwd, sessions),
		tools: opening === "terminal" ? tools : [],
		workspaceOps: ops,
	});
	const done = Promise.withResolvers<{ id: string; summary: string }>();
	void done.promise.catch(() => {});
	const stop = eventBus.on("world-init:result", (value) => {
		const result = value as { id: string; summary: string } | { error: string };
		if ("error" in result) done.reject(new Error(result.error));
		else done.resolve(result);
	});
	const abort = () => {
		eventBus.emit("world-init:cancel", undefined);
		void session.abort();
		done.reject(signal.reason);
	};
	try {
		await session.bindExtensions({ onError: (error) => done.reject(new Error(error.error)) });
		signal.throwIfAborted();
		signal.addEventListener("abort", abort, { once: true });
		await session.prompt(`/init-world ${description}`);
		const result = await done.promise;
		await session.waitForIdle();
		const prompt = referenceLinks(description).length ? "请核实 WORLD.md 中的参考链接，与我确认还原范围。" : CHAT_OPENING_PROMPT;
		return { ...result, openingPrompt: opening === "chat" ? prompt : undefined };
	} finally {
		signal.removeEventListener("abort", abort);
		stop();
		if (!session.isIdle) await session.abort();
		session.dispose();
	}
}
