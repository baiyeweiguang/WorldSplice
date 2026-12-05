import { realpath } from "node:fs/promises";

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { designAgent, memoryAgent } from "./agent.ts";
import { loadWorldContext } from "./context.ts";
import { queryWorldMemory } from "./query.ts";
import { isWorldWorkspace } from "./store.ts";
import { type MemoryEvidence, queueWorldMemory } from "./update.ts";

const evidenceLimit = 24;
const views = Type.Union([
	Type.Literal("summary"),
	Type.Literal("locate"),
	Type.Literal("affected"),
	Type.Literal("validate"),
]);

/** WorldAgent owns Memory lookup, maintenance, and context injection. */
export default function worldMemory(pi: ExtensionAPI, waitForMaintenance = false) {
	let evidence: MemoryEvidence = { requests: [], tools: [] };
	let workspaceRoot: string | undefined;
	let work: Promise<void> | undefined;

	pi.registerTool({
		name: "world_memory",
		label: "World Memory",
		description:
			"Navigate workspace source through state.md. Use summary to list semantic IDs, locate with Entity or System IDs, affected with changed source paths, or validate to check references.",
		parameters: Type.Object({
			view: views,
			keys: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 20 })),
		}),
		defaultActive: false,
		async execute(_id, { view, keys }, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const result = await queryWorldMemory(ctx.cwd, view, keys);
			return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: undefined };
		},
	});

	function schedule(ctx: ExtensionContext, inputs: MemoryEvidence) {
		const model = ctx.model;
		if (!model) return;
		work = (async () => {
			if (!(await isWorldWorkspace(workspaceRoot ?? ctx.cwd))) return;
			const workspace = await realpath(workspaceRoot ?? ctx.cwd);
			await queueWorldMemory(workspace, {
				propose: memoryAgent(workspace, model),
				design: designAgent(workspace, model),
				evidence: inputs,
			});
		})().catch((error: Error) => ctx.ui.notify(`World document maintenance: ${error.message}`, "warning"));
		return work;
	}

	pi.on("session_start", (_event, ctx) => {
		void schedule(ctx, { requests: [], tools: [] });
	});

	pi.on("before_agent_start", async (event, ctx) => {
		workspaceRoot = await loadWorldContext(event.systemPromptOptions, ctx.cwd, ctx.model?.contextWindow ?? 96_000);
	});

	pi.on("agent_end", ({ messages }) => {
		for (const message of messages) {
			if (message.role === "user") {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.filter((item) => item.type === "text")
								.map((item) => item.text)
								.join("\n");
				if (text) evidence.requests.push(text.slice(0, 2_000));
			} else if (message.role === "assistant") {
				for (const item of message.content) {
					if (item.type !== "toolCall") continue;
					if (["write", "edit", "world_patch", "world_apply"].includes(item.name)) {
						evidence.tools.push(`Call ${item.name} ${JSON.stringify(item.arguments).slice(0, 1_400)}`);
					}
				}
			} else if (
				message.role === "toolResult" &&
				!["read", "world_memory", "world_player_view", "world_camera_view"].includes(message.toolName)
			) {
				const diagnostic =
					message.toolName === "world_patch" || message.toolName === "world_apply"
						? message.content
								.filter((item) => item.type === "text")
								.map((item) => item.text)
								.join(" ")
								.slice(0, 1_000)
						: "";
				evidence.tools.push(
					`Result ${message.toolName} ${message.isError ? "error" : "ok"} ${diagnostic}`.trimEnd(),
				);
			}
		}
		evidence = { requests: evidence.requests.slice(-6), tools: evidence.tools.slice(-evidenceLimit) };
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const finished = evidence;
		evidence = { requests: [], tools: [] };
		const update = schedule(ctx, finished);
		if (waitForMaintenance || ctx.mode === "print" || ctx.mode === "json") await update;
	});
	pi.on("session_shutdown", async () => {
		await work;
	});
}
