import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getPackageDir, isBunRuntime } from "../../config.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { resolvePath } from "../../utils/paths.ts";
import { getShellEnv, killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from "../../utils/shell.ts";
import type { ToolDefinition } from "../extensions/types.ts";

/** 世界工具名的全集，包括依赖浏览器的在线工具和由引擎 CLI 执行的开发者工具。 */
export const WORLD_TOOL_NAMES = [
	"world_player_view",
	"world_camera_view",
	"world_query",
	"world_physics",
	"world_restart",
	"world_patch",
	"world_reset",
	"world_init",
	"world_read",
	"world_apply",
	"world_step",
	"capture_gbuffer",
	"export_gbuffer_video",
] as const;

export type WorldToolName = (typeof WORLD_TOOL_NAMES)[number];

const worldPathSchema = Type.String({
	minLength: 1,
	description: "World workspace directory or snapshot JSON path, relative to the session or absolute",
});
const outDirSchema = Type.String({
	minLength: 1,
	description: "New output directory, relative to the session or absolute",
});
const positiveInteger = { minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const jsonObject = Type.Record(Type.String(), Type.Unknown());
const playerViewSchema = Type.Object({});
// A homogeneous array keeps items a single JSON Schema for providers such as Kimi.
const worldPoint = Type.Array(Type.Number(), { minItems: 3, maxItems: 3 });
// 临时截图相机使用世界坐标，垂直视场角用度数。
const cameraViewSchema = Type.Object({
	position: worldPoint,
	target: worldPoint,
	fovDegrees: Type.Optional(Type.Number({ exclusiveMinimum: 0, exclusiveMaximum: 180 })),
});
const querySchema = Type.Object({
	view: Type.Optional(
		Type.Union(
			["summary", "entities", "assets", "screenshot", "patch", "modules", "proxy", "calibrated"].map((view) => Type.Literal(view)),
		),
	),
	id: Type.Optional(Type.String()),
	key: Type.Optional(Type.Object({ streamId: Type.String(), frame: Type.Integer({ minimum: 0 }) })),
	radius: Type.Optional(Type.Number({ minimum: 0 })),
});
const physicsSchema = Type.Object({
	action: Type.Union([Type.Literal("play"), Type.Literal("pause")], {
		description: "Start or pause the live browser physics clock",
	}),
});
const restartSchema = Type.Object({});
const resetSchema = Type.Object({
	reason: Type.String({
		minLength: 1,
		maxLength: 300,
		description: "Explain why the browser runtime needs to be reset. The user sees this reason.",
	}),
});
const entityId = Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" });
const positive = Type.Number({ exclusiveMinimum: 0 });
const unit = Type.Number({ minimum: 0, maximum: 1 });
const boxSize = Type.Array(positive, { minItems: 3, maxItems: 3 });
const material = Type.Object({
	albedo: Type.Array(unit, { minItems: 3, maxItems: 3 }),
	metallic: unit,
	roughness: unit,
});
const shape = Type.Union([
	Type.Object({ type: Type.Literal("box"), size: boxSize }),
	Type.Object({ type: Type.Literal("sphere"), diameter: positive }),
]);
const body = Type.Union([
	Type.Object({ type: Type.Literal("static") }),
	Type.Object({
		type: Type.Literal("dynamic"),
		velocity: worldPoint,
		restitution: unit,
		angularVelocity: Type.Optional(worldPoint),
		mass: Type.Optional(positive),
		friction: Type.Optional(Type.Number({ minimum: 0 })),
	}),
]);
// 资产实体可由注册表补全形状、材质和刚体，碰撞盒使用实体局部坐标。
const entityFields = {
	position: worldPoint,
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
	assetId: Type.Optional(entityId),
	assetVersion: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
	scale: Type.Optional(boxSize),
	rotation: Type.Optional(
		Type.Array(Type.Number(), { minItems: 4, maxItems: 4, description: "Unit quaternion [x, y, z, w]" }),
	),
	collisionBoxes: Type.Optional(
		Type.Array(Type.Object({ center: worldPoint, size: boxSize }), { minItems: 1, maxItems: 256 }),
	),
	proxy: Type.Optional(
		Type.Object(
			{
				semanticClass: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" }),
				bbox: Type.Optional(Type.Object({ center: worldPoint, halfSize: boxSize })),
			},
			{ description: "Semantic class and optional render proxy box in entity-local metres" },
		),
	),
	shape: Type.Optional(shape),
	material: Type.Optional(material),
	body: Type.Optional(body),
};
const entity = Type.Object(
	{ id: entityId, ...entityFields },
	{
		description: "Provide shape, material and body for primitives. A registered asset can supply these defaults.",
	},
);
const entityChanges = Type.Partial(Type.Object({ ...entityFields, material: Type.Partial(material) }));
// 工具调用的操作 schema，地面、相机和实体材质支持只传要修改的字段。
const worldOperation = Type.Union([
	Type.Object({ type: Type.Literal("add"), entity }),
	Type.Object({ type: Type.Literal("update"), id: entityId, changes: entityChanges }),
	Type.Object({ type: Type.Literal("remove"), id: entityId }),
	Type.Object({
		type: Type.Literal("setGround"),
		ground: Type.Object({
			size: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Ground side length in metres" })),
			material: Type.Optional(Type.Partial(material)),
		}),
	}),
	Type.Object({
		type: Type.Literal("setCamera"),
		camera: Type.Object({
			position: Type.Optional(worldPoint),
			target: Type.Optional(worldPoint),
			fovY: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					exclusiveMaximum: Math.PI,
					description: "Vertical field of view in radians",
				}),
			),
			near: Type.Optional(positive),
			far: Type.Optional(positive),
		}),
	}),
	Type.Object({ type: Type.Literal("setGravity"), gravity: Type.Number({ maximum: 0 }) }),
	Type.Object({ type: Type.Literal("upsertEntity"), entity }),
	Type.Object({ type: Type.Literal("removeEntity"), id: entityId }),
]);
// baseRevision 绑定读取时的修订号，requestId 让同一请求可以安全重试。
const livePatchSchema = Type.Object({
	requestId: Type.String(),
	baseRevision: Type.Integer({ minimum: 0 }),
	modules: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description:
				"Publish game/client.ts, game/simulation.ts, or entries under game/modules and game/behaviors. Existing scripts/modules and scripts/behaviors entries are also supported.",
		}),
	),
	operations: Type.Optional(Type.Array(worldOperation, { minItems: 1 })),
	action: Type.Optional(Type.Union([Type.Literal("undo"), Type.Literal("redo")])),
});

const worldInitSchema = Type.Object({
	worldPath: worldPathSchema,
	from: Type.Optional(Type.String({ minLength: 1, description: "Seed snapshot path. Defaults to the built-in demo" })),
	worldId: Type.Optional(Type.String({ description: "World ID for the new snapshot" })),
});
const worldReadSchema = Type.Object({ worldPath: worldPathSchema });
const worldApplySchema = Type.Object({
	worldPath: worldPathSchema,
	baseRevision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	operations: Type.Array(jsonObject, {
		minItems: 1,
		description:
			"Ordered operations using the World State contract. Use upsertEntity with a complete entity, removeEntity with id, setGravity with gravity, setGround with ground, or setCamera with camera. Each operation has a type field.",
	}),
});
const worldStepSchema = Type.Object({
	worldPath: worldPathSchema,
	ticks: Type.Integer(positiveInteger),
	out: Type.Optional(Type.String({ minLength: 1, description: "Destination checkpoint JSON path" })),
});
const captureSchema = Type.Object({
	worldPath: worldPathSchema,
	outDir: outDirSchema,
	frames: Type.Optional(Type.Integer({ ...positiveInteger, description: "Number of frames, default 29" })),
	width: Type.Optional(Type.Integer({ ...positiveInteger, description: "Image width, default 320" })),
	height: Type.Optional(Type.Integer({ ...positiveInteger, description: "Image height, default 180" })),
	fps: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 60, description: "Frame rate, a divisor of 60, default 30" }),
	),
	browser: Type.Optional(Type.Union([Type.Literal("msedge"), Type.Literal("chrome"), Type.Literal("chromium")])),
	images: Type.Optional(Type.Boolean({ description: "Also save same-frame RGB and white-model PNGs" })),
});
const videoSchema = Type.Object({
	inputDir: Type.String({ minLength: 1, description: "G-Buffer sequence directory containing manifest.json" }),
	outDir: outDirSchema,
});
const worldResultSchema = Type.Object({ worldPath: Type.String(), state: jsonObject });
const captureResultSchema = Type.Object({ outDir: Type.String(), manifestPath: Type.String() });
const videoResultSchema = Type.Object({
	outDir: Type.String(),
	manifestPath: Type.String(),
	videos: Type.Array(Type.Object({ plane: Type.String(), path: Type.String() })),
});

/** Locate the WorldEngine checkout from the project root or one of its subdirectories. */
export function findWorldEngine(cwd: string): string | undefined {
	// A browser workspace can live on a different drive from the bundled engine.
	let directory = process.env.WORLDSPLICE_WORKSPACE ? getPackageDir() : resolvePath(cwd);
	while (true) {
		const candidate = join(directory, "WorldEngine");
		if (existsSync(join(candidate, "package.json")) && existsSync(join(candidate, "src", "cli", "world.ts"))) {
			return candidate;
		}
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/** 以引擎目录为工作目录运行 CLI，向上层工具返回标准输出。 */
async function runWorldEngine(
	root: string,
	command: "world" | "capture" | "video",
	args: string[],
	options: { input?: string; signal?: AbortSignal } = {},
): Promise<string> {
	const { input, signal } = options;
	signal?.throwIfAborted();
	const child = spawn(isBunRuntime ? "node" : process.execPath, [join(root, "src", "cli", `${command}.ts`), ...args], {
		cwd: root,
		env: getShellEnv(),
		detached: signal !== undefined && process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const pid = child.pid;
	const onAbort = () => {
		if (pid) killProcessTree(pid);
	};
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-16384);
	});
	child.stdin.on("error", () => {});
	const finished = waitForChildProcess(child);
	if (signal && pid) trackDetachedChildPid(pid);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		child.stdin.end(input);
		const code = await finished;
		signal?.throwIfAborted();
		if (code !== 0) {
			throw new Error(
				`WorldEngine ${command} failed: ${stderr.trim() || stdout.trim() || child.signalCode || code}`,
			);
		}
		return stdout;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		if (signal && pid) untrackDetachedChildPid(pid);
	}
}

function jsonResult(value: JsonObject): AgentToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
		details: undefined,
		structuredContent: value,
	};
}

function imageResult(data: string, frame?: JsonObject, published = false): AgentToolResult {
	const content: AgentToolResult["content"] = [{ type: "image", mimeType: "image/jpeg", data }];
	if (frame) content.push({ type: "text", text: JSON.stringify({ frame, published }) });
	return { content, details: frame ? { frame, published } : undefined };
}

/** 将在线操作转为运行时请求，将开发者操作转为 WorldEngine CLI 调用。 */
export function createWorldToolDefinitions(cwd: string, root: string) {
	async function worldCommand(
		command: "init" | "validate" | "apply" | "step",
		path: string,
		args: string[],
		signal?: AbortSignal,
		input?: string,
	): Promise<AgentToolResult> {
		signal?.throwIfAborted();
		const worldPath = resolvePath(path, cwd);
		// Let started writes finish so the engine can release its transaction lock.
		const stdout = await runWorldEngine(root, "world", [command, "--world", worldPath, "--json", ...args], {
			input,
			signal: command === "validate" ? signal : undefined,
		});
		return jsonResult({ worldPath, state: JSON.parse(stdout) as JsonObject });
	}

	// 请求当前工作区的运行时服务，重置留出玩家审批和场景重建的时间。
	async function bridge(
		action: "patch" | "query" | "physics" | "restart" | "reset",
		input: unknown,
		signal?: AbortSignal,
	): Promise<JsonObject> {
		const url = process.env.WORLDSPLICE_URL;
		const token = process.env.WORLDSPLICE_TOKEN;
		if (!url || !token) {
			if (action !== "query" && action !== "patch") throw new Error("This operation requires a live world");
			const stdout = await runWorldEngine(root, "world", ["request", "--world", cwd], {
				input: JSON.stringify({ action, value: input }),
				signal,
			});
			return JSON.parse(stdout) as JsonObject;
		}
		const timeout = AbortSignal.timeout(action === "reset" || (action === "query" && (input as { view?: string })?.view === "calibrated") ? 100_000 : 45_000);
		const response = await fetch(`${url}/${action}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(input),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const value = (await response.json()) as JsonObject;
		if (!response.ok) throw new Error(String(value.error ?? response.statusText));
		return value;
	}

	async function captureImage(input: unknown, signal?: AbortSignal): Promise<AgentToolResult> {
		const { image, frame, published } = await bridge("query", input, signal);
		if (typeof image !== "string" || !image.length) throw new Error("Runtime returned no camera image");
		return imageResult(image, frame as JsonObject | undefined, published === true);
	}

	return {
		world_player_view: {
			name: "world_player_view",
			label: "Player Camera",
			description: "Get a live image from the player's current camera. Inspect it before editing the world.",
			promptSnippet: "See the current player viewport",
			parameters: playerViewSchema,
			execute: async (_id, _input, signal, _onUpdate, ctx) => {
				if (ctx?.model && !ctx.model.input.includes("image")) {
					throw new Error("Select a model with image input to inspect the player view");
				}
				return captureImage({ view: "screenshot" }, signal);
			},
		} satisfies ToolDefinition<typeof playerViewSchema>,
		world_camera_view: {
			name: "world_camera_view",
			label: "Inspect Viewpoint",
			description:
				"Render the live world from position looking at target. Both are world [x, y, z] coordinates in metres with Y up. Vertical field of view defaults to 60 degrees.",
			promptSnippet: "Inspect the live world from a specified position and target",
			parameters: cameraViewSchema,
			execute: async (_id, camera, signal, _onUpdate, ctx) => {
				if (ctx?.model && !ctx.model.input.includes("image")) {
					throw new Error("Select a model with image input to inspect a camera view");
				}
				return captureImage({ view: "camera", camera }, signal);
			},
		} satisfies ToolDefinition<typeof cameraViewSchema>,
		world_query: {
			name: "world_query",
			label: "Query World",
			description:
				"Read the current world revision and live state. Use view=proxy with an optional entity id to verify registered semantic classes, boxes, skeletons, and diagnostics after publishing.",
			parameters: querySchema,
			execute: async (_id, input, signal) =>
				input.view === "screenshot"
					? captureImage(input, signal)
					: jsonResult(await bridge("query", input, signal)),
		} satisfies ToolDefinition<typeof querySchema>,
		world_physics: {
			name: "world_physics",
			label: "Control World Physics",
			description:
				"Start or pause the live browser physics clock. This controls the open world viewport only; use world_step for offline fixed-tick simulation of a saved snapshot.",
			promptSnippet: "Start or pause live browser physics",
			parameters: physicsSchema,
			executionMode: "sequential",
			execute: async (_id, input, signal) => jsonResult(await bridge("physics", input, signal)),
		} satisfies ToolDefinition<typeof physicsSchema>,
		world_restart: {
			name: "world_restart",
			label: "Restart World Round",
			description:
				"Start a new live game round from the latest published workspace baseline. This clears runtime HP, timers, events, projectiles and dynamic poses without changing the saved revision.",
			promptSnippet: "Restart the live game round from its baseline",
			parameters: restartSchema,
			executionMode: "sequential",
			execute: async (_id, _input, signal) => jsonResult(await bridge("restart", {}, signal)),
		} satisfies ToolDefinition<typeof restartSchema>,
		world_patch: {
			name: "world_patch",
			label: "Patch World",
			description:
				"Publish TypeScript world modules or submit scene edits against baseRevision. Choose modules, operations, or action (undo/redo). Edit the owning module for generated entities. Retry identical requests with the same requestId.",
			promptGuidelines: [
				"Use world_query to read the published revision. If a session is online, inspect the identified player frame when relevant.",
			],
			parameters: livePatchSchema,
			executionMode: "sequential",
			execute: async (_id, input) => jsonResult(await bridge("patch", input)),
		} satisfies ToolDefinition<typeof livePatchSchema>,
		world_reset: {
			name: "world_reset",
			label: "Reset Live World",
			description:
				"Ask the user to approve rebuilding the browser runtime from the latest saved revision. Approval resets the player, camera, and live simulation. The saved world and edit history are preserved.",
			promptSnippet: "Request an approved reset of the live world",
			parameters: resetSchema,
			executionMode: "sequential",
			execute: async (_id, input, signal) => jsonResult(await bridge("reset", input, signal)),
		} satisfies ToolDefinition<typeof resetSchema>,
		world_init: {
			name: "world_init",
			label: "Initialize World",
			description: "Initialize a workspace release or standalone World State snapshot from a seed at revision zero.",
			promptSnippet: "Create a new World State snapshot from a seed",
			parameters: worldInitSchema,
			outputSchema: worldResultSchema,
			executionMode: "sequential",
			execute: async (_id, { worldPath, from, worldId }, signal) =>
				worldCommand(
					"init",
					worldPath,
					[
						...(from === undefined ? [] : ["--from", resolvePath(from, cwd)]),
						...(worldId === undefined ? [] : ["--id", worldId]),
					],
					signal,
				),
		} satisfies ToolDefinition<typeof worldInitSchema>,
		world_read: {
			name: "world_read",
			label: "Read World State",
			description: "Validate and read a persistent World State snapshot, including its revision, tick and entities.",
			promptSnippet: "Read and validate a World State snapshot",
			parameters: worldReadSchema,
			outputSchema: worldResultSchema,
			execute: async (_id, { worldPath }, signal) => worldCommand("validate", worldPath, [], signal),
		} satisfies ToolDefinition<typeof worldReadSchema>,
		world_apply: {
			name: "world_apply",
			label: "Apply World Transaction",
			description: "Validate and atomically apply ordered World State operations at the specified base revision.",
			promptSnippet: "Apply a revision-checked scene transaction",
			promptGuidelines: [
				"Use world_read to get the current revision before world_apply. Re-read state if a revision conflict occurs.",
			],
			parameters: worldApplySchema,
			outputSchema: worldResultSchema,
			executionMode: "sequential",
			execute: async (_id, { worldPath, baseRevision, operations }, signal) =>
				worldCommand("apply", worldPath, ["--patch", "-"], signal, JSON.stringify({ baseRevision, operations })),
		} satisfies ToolDefinition<typeof worldApplySchema>,
		world_step: {
			name: "world_step",
			label: "Step World Physics",
			description: "Advance a workspace baseline or snapshot by fixed 60 Hz ticks and save a checkpoint.",
			promptSnippet: "Advance fixed physics ticks and save the world",
			parameters: worldStepSchema,
			outputSchema: worldResultSchema,
			executionMode: "sequential",
			execute: async (_id, { worldPath, ticks, out }, signal) =>
				worldCommand(
					"step",
					worldPath,
					["--ticks", String(ticks), ...(out ? ["--out", resolvePath(out, cwd)] : [])],
					signal,
				),
		} satisfies ToolDefinition<typeof worldStepSchema>,
		capture_gbuffer: {
			name: "capture_gbuffer",
			label: "Capture G-Buffer",
			description:
				"Capture a five-plane G-Buffer sequence from a workspace or snapshot, optionally with same-frame RGB and white-model PNGs.",
			promptSnippet: "Capture G-Buffer frames and a sequence manifest",
			parameters: captureSchema,
			outputSchema: captureResultSchema,
			executionMode: "sequential",
			execute: async (_id, { worldPath, outDir, frames, width, height, fps, browser, images }, signal) => {
				const output = resolvePath(outDir, cwd);
				const args = ["--world", resolvePath(worldPath, cwd), "--out", output];
				for (const [flag, value] of Object.entries({ frames, width, height, fps, browser })) {
					if (value !== undefined) args.push(`--${flag}`, String(value));
				}
				if (images) args.push("--images");
				await runWorldEngine(root, "capture", args, { signal });
				return jsonResult({ outDir: output, manifestPath: join(output, "manifest.json") });
			},
		} satisfies ToolDefinition<typeof captureSchema>,
		export_gbuffer_video: {
			name: "export_gbuffer_video",
			label: "Export G-Buffer Videos",
			description: "Export five synchronized debug MP4s from a captured G-Buffer sequence.",
			promptSnippet: "Export five playable G-Buffer debug MP4s",
			parameters: videoSchema,
			outputSchema: videoResultSchema,
			executionMode: "sequential",
			execute: async (_id, { inputDir, outDir }, signal) => {
				const output = resolvePath(outDir, cwd);
				await runWorldEngine(root, "video", ["--input", resolvePath(inputDir, cwd), "--out", output], { signal });
				const manifestPath = join(output, "manifest.json");
				const { videos } = JSON.parse(await readFile(manifestPath, "utf8")) as {
					videos: { plane: string; file: string }[];
				};
				return jsonResult({
					outDir: output,
					manifestPath,
					videos: videos.map(({ plane, file }) => ({ plane, path: join(output, file) })),
				});
			},
		} satisfies ToolDefinition<typeof videoSchema>,
	};
}
