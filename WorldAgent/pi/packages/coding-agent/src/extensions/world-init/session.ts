import { referenceLinks } from "./link-review.ts";
import { getAgentDir } from "../../config.ts";
import { createEventBus } from "../../core/event-bus.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { createToolDefinition } from "../../core/tools/index.ts";
import { createWorkspaceOperations } from "../../core/tools/workspace-operations.ts";
import worldMemory from "../world-memory/index.ts";
import worldInit from "./index.ts";
import { CHAT_OPENING_PROMPT } from "./prompt.ts";

/** Create the snapshot and hand the opening prompt to the browser's chat session. */
export function prepareWorldForChat(cwd: string, description: string, sessions: string, signal: AbortSignal) {
	return runInitCommand(cwd, description, sessions, signal);
}

/** Initialize and author a complete world for callers without a browser chat. */
export async function initializeWorldSession(
	cwd: string,
	description: string,
	runner: string,
	sessions: string,
	capabilities: string,
	signal: AbortSignal,
	opening: "terminal" | "chat" = "terminal",
) {
	if (opening === "chat") return prepareWorldForChat(cwd, description, sessions, signal);
	return runInitCommand(cwd, description, sessions, signal, { runner, capabilities });
}

async function runInitCommand(
	cwd: string,
	description: string,
	sessions: string,
	signal: AbortSignal,
	authoring?: { runner: string; capabilities: string },
) {
	const tools = ["read", "write", "edit", "powershell"] as const;
	const ops = authoring && createWorkspaceOperations(cwd, authoring.runner);
	const opening = authoring ? "terminal" : "chat";
	const eventBus = createEventBus();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		eventBus,
		extensionFactories: [
			(pi) => {
				worldInit(pi, opening);
				if (authoring) worldMemory(pi, true);
			},
		],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPrompt: authoring ? [authoring.capabilities] : [],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		resourceLoader: loader,
		sessionManager: SessionManager.create(cwd, sessions),
		tools: ops ? [...tools] : [],
		customTools: ops
			? tools.map((name) =>
					createToolDefinition(name, cwd, {
						read: { operations: ops.read },
						write: { operations: ops.write },
						edit: { operations: ops.edit },
						powershell: { operations: ops.shell, exposeSessionEnvironment: false },
					}),
				)
			: [],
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
