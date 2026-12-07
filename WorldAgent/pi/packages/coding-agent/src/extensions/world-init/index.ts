import { linkReview, referenceLinks } from "./link-review.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { INIT_PROMPT, OPENING_PROMPT } from "./prompt.ts";
import {
	assertUninitialized,
	creationInput,
	folders,
	parseBrief,
	publishInitial,
	publishOpening,
	readSeed,
	scaffold,
	sdkPath,
	sdkReference,
} from "./workspace.ts";

export default function worldInit(pi: ExtensionAPI, opening: "terminal" | "chat" = "terminal", prepare?: () => Promise<string>) {
	linkReview(pi);
	pi.registerTool({
		name: "ask_user",
		label: "Ask user",
		description:
			"Ask the user for requirements, preferences or decisions and wait for their answers. Group related questions in one call. Supply options for meaningful choices; the UI also accepts a custom answer.",
		parameters: Type.Object({
			questions: Type.Array(
				Type.Object({
					prompt: Type.String({
						minLength: 1,
						maxLength: 4000,
						pattern: "\\S",
						description: "Question in the user's language.",
					}),
					references: Type.Optional(
						Type.Array(Type.String({ pattern: "^ref-[a-f0-9]{20}$" }), {
							maxItems: 6,
							description: "Saved visual references to show with this question.",
						}),
					),
					options: Type.Optional(
						Type.Array(Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" }), {
							minItems: 2,
							maxItems: 8,
							uniqueItems: true,
							description: "Distinct choices in the user's language. Omit for an open-ended question.",
						}),
					),
				}),
				{ minItems: 1, maxItems: 12 },
			),
		}),
		defaultActive: false,
		executionMode: "sequential",
		async execute(_id, { questions }, signal, _onUpdate, ctx) {
			if (!ctx.hasUI) throw new Error("This session cannot collect user input.");
			const custom = "自定义回答";
			const answers: { question: string; answer: string | null }[] = [];
			for (const [index, { prompt, options, references }] of questions.entries()) {
				const question =
					questions.length === 1 ? prompt.trim() : `${index + 1}/${questions.length} ${prompt.trim()}`;
				const preview = references?.length ? question + "\n" + references.join(" ") : question;
				const choices = [...new Set(options?.map((choice) => choice.trim()))].filter((choice) => choice !== custom);
				let response = choices.length ? await ctx.ui.select(preview, [...choices, custom], { signal }) : custom;
				if (response === custom) response = await ctx.ui.input(preview, "输入回答，可补充自己的要求", { signal });
				const answer = response?.trim() || null;
				answers.push({ question, answer });
				if (answer === null) break;
			}
			return {
				content: [
					{
						type: "text",
						text: answers
							.map(
								({ question, answer }) =>
									`${question}\nUser answer: ${answer ?? "Pending. Leave dependent work paused."}`,
							)
							.join("\n\n"),
					},
				],
				details: { answers },
			};
		},
	});

	let active: { controller: AbortController; id?: string; attempts: number } | undefined;
	function finish(result: { id: string; summary: string } | { error: string }, ctx: ExtensionContext) {
		active?.controller.abort();
		active = undefined;
		pi.events.emit("world-init:result", result);
		if ("error" in result) ctx.ui.notify(result.error, "error");
		else pi.sendMessage({ customType: "world-created", content: `${ctx.cwd}\n${result.summary}`, display: true });
	}

	for (const name of ["init-world", "init_world", "init_wolrd"]) {
		pi.registerCommand(name, {
			description: "Initialize a WorldSplice world in the current directory",
			handler: async (args, ctx) => {
				if (active || !ctx.isIdle()) {
					ctx.ui.notify("请先等待当前任务结束。", "warning");
					return;
				}
				const run = { controller: new AbortController(), attempts: 0, id: undefined as string | undefined };
				active = run;
				try {
					await assertUninitialized(ctx.cwd);
					const description = (args.trim() || (ctx.mode === "tui" ? await ctx.ui.input("世界描述") : ""))?.trim();
					const input = creationInput.safeParse({ description });
					if (!input.success) throw new Error("Usage: /init-world <world description, 1-16000 characters>");
					const model = ctx.model;
					if (!model && opening !== "chat") throw new Error("Pi 尚未配置模型，请先使用 /login 和 /model。");
					const initial = await readSeed();
					const manifest = {
						description: input.data.description,
						scaffold: {
							folders,
							ground: initial.ground,
							camera: initial.camera,
							entities: [],
							revision: 0,
							tick: 0,
						},
					};
					let repair: { previousResponse: string; validationError: string } | undefined;
					let repeats = 0;
					const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(180000)]);
					const pendingLinks = opening === "chat" && referenceLinks(input.data.description).length > 0;
					if (opening === "chat") run.id = await scaffold(ctx.cwd, input.data.description, undefined, initial);
					while (!run.id) {
						signal.throwIfAborted();
						const reply = await ctx.modelRegistry
							.streamSimple(
								model!,
								{
									systemPrompt: INIT_PROMPT,
									messages: [
										{ role: "user", content: JSON.stringify({ ...manifest, repair }), timestamp: Date.now() },
									],
								},
								{ signal, maxRetries: 0 },
							)
							.result();
						signal.throwIfAborted();
						if (reply.stopReason === "error" || reply.stopReason === "aborted")
							throw new Error(`Pi 模型调用失败：${reply.errorMessage ?? reply.stopReason}`);
						const response = reply.content
							.filter((p) => p.type === "text")
							.map((p) => p.text)
							.join("\n");
						let brief: ReturnType<typeof parseBrief>;
						try {
							brief = parseBrief(response);
						} catch (error) {
							repeats = repair?.previousResponse === response ? repeats + 1 : 1;
							if (repeats >= 3) throw new Error(`Pi 连续三次返回相同的无效说明。\n${String(error)}`);
							repair = { previousResponse: response, validationError: String(error) };
							continue;
						}
						run.id = await scaffold(ctx.cwd, input.data.description, brief, initial);
						break;
					}
					const sdk = await sdkReference();
					run.controller.signal.throwIfAborted();
					await writeFile(join(ctx.cwd, sdkPath), sdk, { flag: "wx" });
					const capabilities = await prepare?.();
					if (opening === "chat") {
						await publishInitial(ctx.cwd, run.controller.signal);
						finish({ id: run.id, summary: pendingLinks ? "初始快照已就绪，等待核实参考链接。" : "世界说明和初始快照已就绪。" }, ctx);
						return;
					}
					pi.sendUserMessage(`${OPENING_PROMPT}\n${capabilities ?? ""}\n\nWorld SDK:\n${sdk}`);
				} catch (error) {
					finish({ error: String(error instanceof Error ? error.message : error) }, ctx);
				}
			},
		});
	}

	// Publish only after an assistant finishes coding, never between its tool calls.
	pi.on("turn_end", async ({ message, toolResults }, ctx) => {
		const run = active;
		if (!run?.id || message.role !== "assistant" || toolResults.length || message.stopReason === "toolUse") return;
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			finish({ error: `Pi 首轮场景编写失败：${message.errorMessage ?? message.stopReason}` }, ctx);
			return;
		}
		try {
			await publishOpening(
				ctx.cwd,
				ctx.signal ? AbortSignal.any([run.controller.signal, ctx.signal]) : run.controller.signal,
			);
			const summary = message.content
				.filter((p) => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			finish({ id: run.id, summary }, ctx);
		} catch (error) {
			const diagnostic = String(error).slice(0, 3000);
			if (!run.controller.signal.aborted && !ctx.signal?.aborted && ++run.attempts < 3)
				pi.sendUserMessage(`Repair the existing opening scene in place. Host compiler diagnostic:\n${diagnostic}`, {
					deliverAs: "followUp",
				});
			else finish({ error: `Pi 首轮场景未通过校验：${diagnostic}` }, ctx);
		}
	});
	pi.on("agent_settled", ({ aborted }, ctx) => {
		if (aborted && active) finish({ error: "Pi 世界初始化已取消。" }, ctx);
	});
	pi.on("session_shutdown", () => {
		active?.controller.abort();
		active = undefined;
	});
	pi.events.on("world-init:cancel", () => active?.controller.abort());
}
