import { pendingBrief, referenceLinks } from "./link-review.ts";
import { emptyMemory } from "../world-memory/document.ts";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { getPackageDir } from "../../config.ts";

export const creationInput = z.strictObject({ description: z.string().trim().min(1).max(16_000) });
const paragraph = z.string().trim().min(1).max(4000);
function textList(value: unknown) {
	const items = typeof value === "string" ? [value] : value;
	return Array.isArray(items) ? items.filter((item) => typeof item !== "string" || item.trim() !== "") : items;
}
const notes = z.preprocess(textList, z.array(paragraph).min(1).max(16));
export const folders = ["game", "assets", "output", "attachments"];
export const sdkPath = "game/world-sdk.d.ts";
const briefSchema = z.object({
	title: paragraph,
	premise: z.preprocess(
		(value) =>
			Array.isArray(value) && value.every((v) => typeof v === "string")
				? value
						.map((v) => v.trim())
						.filter(Boolean)
						.join("\n\n")
				: value,
		paragraph,
	),
	goals: notes,
	layout: notes,
	interactions: notes,
	acceptance: notes,
	questions: z.preprocess((value) => textList(value ?? []), z.array(paragraph).max(12)),
});
class BriefResponseError extends Error {}

export function parseBrief(stdout: string) {
	const body = stdout.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1");
	if (!body.trim()) throw new BriefResponseError("Pi 未返回世界说明正文（输出为空）。");
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		const reason = excerpt(error.message);
		const offset = /\bposition (\d+)\b/.exec(error.message);
		const start = offset ? Math.max(0, Number(offset[1]) - 30) : 0;
		throw new BriefResponseError(
			"Pi 返回的世界说明不是有效 JSON：" +
				reason +
				"\n" +
				(offset ? "出错位置附近：" : "回复开头：") +
				excerpt(body.slice(start)),
		);
	}
	const parsed = briefSchema.safeParse(value, { reportInput: true });
	if (parsed.success) return parsed.data;
	const issues = parsed.error.issues;
	const types: Record<string, string> = {
		string: "字符串",
		array: "数组",
		object: "对象",
		number: "数字",
		boolean: "布尔值",
		null: "null",
	};
	const details = issues.slice(0, 6).map((issue) => {
		const path =
			issue.path.reduce<string>(
				(s, k) => (typeof k === "number" ? `${s}[${k}]` : (s ? `${s}.` : "") + String(k)),
				"",
			) || "根节点";
		if (issue.code === "invalid_type") {
			const expected = types[issue.expected] ?? issue.expected;
			if (issue.input === undefined) return `${path}：缺少必填字段，应为${expected}`;
			const actual = issue.input === null ? "null" : Array.isArray(issue.input) ? "array" : typeof issue.input;
			return `${path}：应为${expected}，实际为${types[actual] ?? actual}`;
		}
		return `${path}：${excerpt(issue.message)}`;
	});
	if (issues.length > details.length) details.push(`另有 ${issues.length - details.length} 项未列出`);
	throw new BriefResponseError(`Pi 返回的 JSON 字段校验失败（${issues.length} 项）：\n${details.join("\n")}`);
}

// Diagnostics also appear in the terminal: bound model text and strip control characters.
function excerpt(text: string) {
	const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
	return clean.length > 160 ? `${clean.slice(0, 160)}…` : clean;
}

// The engine supplies templates and the compiler, never the destination directory.
const engine = () => resolve(getPackageDir(), "../../../../WorldEngine");

export async function assertUninitialized(cwd: string) {
	const metadata = await lstat(join(cwd, ".worldsplice")).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (metadata && !metadata.isDirectory()) throw new Error("Pi 无法初始化：.worldsplice 不是普通目录。");
	// The command may run in a populated terminal directory. Never scaffold through a junction.
	for (const path of folders) {
		const item = await lstat(join(cwd, path)).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (item && !item.isDirectory()) throw new Error(`Pi 无法初始化：${path} 不是普通目录。`);
	}
	for (const path of [
		"WORLD.md",
		"state.md",
		".worldsplice/revisions.json",
		".worldsplice/revisions.pending.json",
		"state.json",
		"state.init.json",
		"state.build.json",
		"state.build.json.lock.sqlite",
		"assets/registry.json",
		sdkPath,
	]) {
		try {
			await lstat(join(cwd, path));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		throw new Error(`Pi 未修改当前目录：${path} 已存在。`);
	}
}

export async function readSeed() {
	const seed = JSON.parse(await readFile(join(engine(), "examples/world-seed.json"), "utf8"));
	return { ...seed, revision: 0, tick: 0, entities: [], ground: { ...seed.ground, size: 64 } };
}

export async function scaffold(
	directory: string,
	description: string,
	brief: ReturnType<typeof parseBrief> | undefined,
	initial: Awaited<ReturnType<typeof readSeed>>,
) {
	await assertUninitialized(directory);
	const name = basename(directory);
	const id = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)
		? name
		: `world-${createHash("sha256").update(directory).digest("hex").slice(0, 12)}`;
	const seed = join(directory, `.seed-${randomUUID()}.json`);
	await writeFile(seed, JSON.stringify(initial), { flag: "wx" });
	try {
		await promisify(execFile)(
			process.execPath,
			[
				join(engine(), "src/cli/world.ts"),
				"init",
				"--world",
				join(directory, "state.init.json"),
				"--from",
				seed,
				"--id",
				id,
			],
			{ cwd: directory, windowsHide: true },
		);
	} finally {
		await rm(seed, { force: true });
	}
	for (const sub of folders) await mkdir(join(directory, sub), { recursive: true });
	const section = (title: string, items: string[]) => `## ${title}\n\n${items.map((x) => `- ${x}`).join("\n")}`;
	const doc = !brief ? (referenceLinks(description).length ? pendingBrief(description) : "# " + id + "\n\n## 用户原始描述\n\n" + description + "\n") : `${[
		`# ${brief.title}`,
		brief.premise,
		`## 用户原始描述\n\n${description}`,
		section("体验目标", brief.goals),
		section("空间与实体规划", brief.layout),
		section("交互与规则规划", brief.interactions),
		section("验收场景", brief.acceptance),
		...(brief.questions.length ? [section("待确认", brief.questions)] : []),
		"## 初始基线\n\n创建时 revision 0：64 米平地、相机、无实体。以上场景与交互为设计目标。现有实现从 game/ 源码核对，已发布版本通过 world_query 查询。",
		section("后续开发与核验", [
			"game/client.ts 挂载 Three.js 世界；固定步长逻辑可放在 game/simulation.ts，其他文件按需拆分。SDK 声明见 game/world-sdk.d.ts，资产登记在 assets/registry.json。",
			"发布前用 world_query 读取最新 revision，再通过 world_patch 提交。发布记录由 WorldEngine 写入。",
			"用 world_camera_view 检查布局，在玩家视角验证交互；导出证据放在 output/，快照放在 snapshots/。",
		]),
	].join("\n\n")}\n`;
	await writeFile(join(directory, "WORLD.md"), doc, { flag: "wx" });
	await writeFile(join(directory, "state.md"), emptyMemory, {
		flag: "wx",
	});
	await writeFile(join(directory, "assets/registry.json"), "{}\n", { flag: "wx" });
	return id;
}

export async function sdkReference() {
	return readFile(join(engine(), "src/world/module-sdk.d.ts"), "utf8");
}

export async function publishOpening(workspace: string, signal?: AbortSignal) {
	const modules = ["game/client.ts"];
	for (const entry of await readdir(join(workspace, "game"), { withFileTypes: true })) {
		if (entry.name === "simulation.ts" && entry.isFile()) modules.push("game/simulation.ts");
		if ((entry.name === "modules" || entry.name === "behaviors") && entry.isDirectory()) {
			for (const item of await readdir(join(workspace, "game", entry.name), { withFileTypes: true })) {
				if (item.name.endsWith(".ts") && item.isFile()) modules.push(`game/${entry.name}/${item.name}`);
			}
		}
	}
	await publishInitial(workspace, signal, modules.sort());
}

export async function publishInitial(workspace: string, signal?: AbortSignal, modules?: string[]) {
	const initial = join(workspace, "state.init.json");
	const child = promisify(execFile)(
		process.execPath,
		[
			join(engine(), "src/cli/world.ts"),
			"init",
			"--world",
			workspace,
			"--from",
			initial,
			...(modules ? ["--patch", "-"] : []),
		],
		{ cwd: workspace, windowsHide: true, encoding: "utf8", signal, timeout: 120_000 },
	);
	child.child.stdin?.on("error", () => {});
	child.child.stdin?.end(modules ? JSON.stringify({ baseRevision: 0, modules }) : undefined);
	await child;
	await rm(initial, { force: true });
	await rm(`${initial}.lock.sqlite`, { force: true });
}
