import {lstat,readFile} from "node:fs/promises";
import {join} from "node:path";
import {WorldPublisher} from "../../world/publisher.ts";
import { RESET_APPROVAL_TIMEOUT_MS, type ResetApproval, type Viewpoint } from "../protocol.ts";
import { readRegistry } from "../../world/assets.ts";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { WorldState } from "../../world/state.ts";
import { moduleStatus } from "../../world/module-build.ts";
import { roundState } from "../../world/game-contract.ts";
import { entityCaptureId } from "../../proxy-channels.ts";
import { semanticClassSchema } from "../../world/entity-proxy.ts";

const point = z.tuple([z.number(), z.number(), z.number()]);
const viewpoint = z.strictObject({
  position: point,
  target: point,
  fovDegrees: z.number().gt(0).lt(180).default(60),
}).refine(({ position, target }) => {
  const distance = Math.hypot(...position.map((value, axis) => value - target[axis]));
  return Number.isFinite(distance) && distance > 1e-6;
}, "Camera needs a finite look direction");
const querySchema = z.union([
  z.strictObject({ view: z.literal("calibrated"), id: z.string().regex(/^[a-z0-9_-]{1,64}$/) }),
  z.strictObject({ view: z.literal("camera"), camera: viewpoint }),
  z.strictObject({
    view: z.enum(["summary", "entities", "assets", "screenshot", "patch", "modules", "proxy"]).default("summary"),
    id: z.string().optional(),
    key:z.object({streamId:z.uuid(),frame:z.int().nonnegative()}).optional(),
    radius: z.number().nonnegative().optional(),
  }),
]);

type RuntimeRequest =
  | { type: "camera"; camera: Viewpoint }
  | { type: "play"; playing: boolean }
  | { type: "restart" }
  | { type: "prepare" | "apply"; state: WorldState }
  | { type: "reset"; state: WorldState; deadline: number }
  | { type: "proxy"; entityId?: string }
  | Omit<ResetApproval, "id">
  | { type: "observe" | "poses" } | { type:"screenshot";key?:{streamId:string;frame:number} };

const resetSchema = z.strictObject({ reason: z.string().trim().min(1).max(300) });
const physicsSchema = z.strictObject({ action: z.enum(["play", "pause"]) });
const proxySummarySchema = z.strictObject({
  tick: z.int().nonnegative(),
  revision: z.int().nonnegative(),
  registryRevision: z.int().nonnegative(),
  count: z.int().nonnegative(),
  truncated: z.boolean(),
  entities: z.array(z.strictObject({
    id: entityCaptureId,
    index: z.int().min(2).max(65535).optional(),
    semanticClass: semanticClassSchema,
    bbox: z.boolean(),
    joints: z.int().nonnegative(),
    status: z.enum(["visible", "hidden", "detached", "view-only", "unavailable"]),
    source: z.enum(["registered", "declared", "legacy"]),
  })).max(100),
  diagnostics: z.array(z.strictObject({ id: entityCaptureId, error: z.string() })),
});
const physicsStatusSchema = z.strictObject({
  playing: z.boolean(),
  tick: z.int().nonnegative(),
  worldId: z.string().max(64),
});
const roundStatusSchema = z.strictObject({
  worldId: z.string().max(64), roundId: z.uuid(), tick: z.int().nonnegative(),
  playing: z.boolean(), round: roundState,
});
const runtimeRevision = z.object({
  revision:z.int().nonnegative(),
  activation:z.enum(["current","in-place","replacement","legacy"]).optional(),
  activationFailure:z.object({revision:z.int().nonnegative(),error:z.string()}).optional(),
});
const activationResult = z.object({
  activeRevision:z.int().nonnegative(),
  activation:z.enum(["current","in-place","replacement","legacy"]),
});
const resetFrameSchema = z.object({
  contextId: z.uuid(),
  width: z.int().nonnegative(),
  height: z.int().nonnegative(),
  viewportDrawCalls: z.int().nonnegative(),
  firstFrame: z.enum(["visible", "background-only", "black", "unavailable"]),
  roundId: z.uuid(), tick: z.int().nonnegative(), playing: z.boolean(), round: roundState,
});
function activationStatus(live:z.infer<typeof runtimeRevision>|undefined,publishedRevision:number) {
  const activeRevision=live?.revision??null;
  if(live?.activationFailure?.revision===publishedRevision)
    return {publishedRevision,activeRevision,activation:"failed" as const,error:live.activationFailure.error};
  return {publishedRevision,activeRevision,activation:activeRevision===publishedRevision?live?.activation:undefined};
}
/** 连接世界存档与现场浏览器，处理在线查询、事务和审批重置。 */
export class RuntimeBridge {
  // 仅一个页面负责响应运行时请求，断开后从已连接的跟随页面中接替。
  private writer?: WebSocket;
  private followers = new Set<WebSocket>();
  // 按消息 ID 保存尚未返回的浏览器调用，收到对应回执后完成。
  private inflight = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  private busy = false;
  private awaitingReset = false;
  private captures = 0;
  constructor(workspace: string, history: string) {
    this.workspace = workspace;
    this.publisher = new WorldPublisher(workspace,history);
  }
  readonly workspace: string;
  private readonly publisher:WorldPublisher;

  get working() { return this.busy || this.awaitingReset || this.captures > 0; }
  get online() { return this.writer?.readyState === 1; }

  current() { return this.publisher.current(); }

  attach(socket: WebSocket): void {
    if (this.writer) {
      this.followers.add(socket);
      socket.once("close", () => this.followers.delete(socket));
      return;
    }
    this.writer = socket;
    socket.send(JSON.stringify({ type: "writer" }));
    socket.on("message", raw => {
      try {
        const response = JSON.parse(raw.toString());
        const call = this.inflight.get(response.id);
        if (response.error) call?.reject(new Error(String(response.error)));
        else call?.resolve(response.value);
      } catch { socket.close(1003); }
    });
    socket.once("close", () => {
      if (this.writer !== socket) return;
      this.writer = undefined;
      for (const call of this.inflight.values()) call.reject(new Error("Runtime disconnected"));
      const next = [...this.followers].find(s => s.readyState === s.OPEN);
      if (next) { this.followers.delete(next); this.attach(next); }
    });
  }

  private async call(request: RuntimeRequest, timeoutMs = 15000, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const socket = this.writer;
    if (!socket || socket.readyState !== socket.OPEN) throw new Error("No writable runtime connected");
    const id = randomUUID();
    const result = Promise.withResolvers<unknown>();
    this.inflight.set(id, result);
    const abort = () => result.reject(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => result.reject(new Error(
      request.type === "confirm-reset" ? "Reset approval timed out" : "Runtime response timed out",
    )), timeoutMs);
    try {
      socket.send(JSON.stringify({ ...request, id }));
      return await result.promise;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      this.inflight.delete(id);
      if (request.type === "confirm-reset" && socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "cancel-reset", id }));
      }
    }
  }

  private async observeRevision() {
    if(!this.online)return;
    const live=runtimeRevision.safeParse(await this.call({type:"observe"},2000).catch(()=>undefined));
    return live.data;
  }

  /** 按视图读取存档、现场实体位姿、截图或事务确认状态。 */
  private async captureCalibrated(id: string) {
    this.captures++;
    try {
      const root = join(this.workspace, "output");
      const path = join(root, "cameras-" + id + ".json");
      if (!(await lstat(root)).isDirectory()) throw Error("Invalid output directory");
      const file = await lstat(path);
      if (!file.isFile() || file.size > 256 * 1024) throw Error("Invalid cameras file");
      const request = JSON.parse(await readFile(path, "utf8"));
      if (request.views?.length > 16 || request.size?.width * request.size?.height > 1048576)
        throw Error("Capture up to 16 calibrated views of at most one megapixel per request");
      const { captureViews } = await import("../../cli/capture-views.ts");
      const directory = "capture-" + randomUUID();
      const modules = z.array(z.string()).default([]).parse(request.modules);
      const index = await captureViews(this.workspace, request, join(root, directory), modules);
      return {
        directory: "output/" + directory,
        revision: index.revision,
        navigation: index.navigation,
        candidate: index.candidate,
        entry: index.entry,
        frames: index.frames.map(f => f.frame),
      };
    } finally {
      this.captures--;
    }
  }

  async query(input: unknown = {}) {
    const q = querySchema.parse(input);
    if (q.view === "calibrated") return this.captureCalibrated(q.id);
    if(q.view==="camera" || q.view==="screenshot") {
      return this.call(q.view==="camera" ? {type:"camera",camera:q.camera} : {type:"screenshot",key:q.key});
    }
    const state = await this.current();
    if (q.view === "proxy") {
      const entityId = q.id === undefined ? undefined : entityCaptureId.parse(q.id);
      const live = this.online ? proxySummarySchema.parse(await this.call({ type:"proxy", entityId })) : null;
      return { worldId:state.worldId, publishedRevision:state.revision, activeRevision:live?.revision ?? null, live };
    }
    if (q.view === "modules") return { revision: state.revision, modules: await moduleStatus(this.workspace, state.modules ?? [], q.id) };
    if (q.view === "patch") {
      const id = z.uuid().parse(q.id);
      const entry = await this.publisher.historyEntry(id, "ids");
      if (entry) {
        const live=await this.observeRevision();
        return { patchId: entry.patchId, revision: entry.revision, status:
          state.revision >= entry.revision ? "committed" : "pending",
          ...activationStatus(live,state.revision) };
      }
      throw new Error("Unknown patch");
    }
    if (q.view === "assets") return { assets: await readRegistry(this.workspace).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return {}; throw error;
    }) };
    const publishedRevision=state.revision;
    if(!this.online && q.view==="summary")
      return {worldId:state.worldId,revision:publishedRevision,publishedRevision,activeRevision:null,live:null,count:state.entities.length};
    const live = await this.call({ type: "observe" }) as z.infer<typeof runtimeRevision> & {camera:number[];player?:number[]};
    if (!live) throw new Error("Runtime is not viewing this world");
    const activation=activationStatus(live,publishedRevision);
    if (q.view === "entities") {
      const poses = await this.call({ type: "poses" }) as WorldState["entities"];
      const center = live.player ?? live.camera;
      const owners = new Map(state.modules?.flatMap(m => m.entities.map(id => [id, m.entry] as const)));
      return { revision: publishedRevision, ...activation, live, entities: poses.filter(e =>
        (!q.id || e.id === q.id) && (q.radius === undefined || Math.hypot(...e.position.map((v, i) => v - center[i])) <= q.radius))
        .map(e => ({ ...e, owner: owners.get(e.id) })) };
    }
    return {
      worldId: state.worldId, revision: publishedRevision, ...activation, live,
      ground: state.ground, camera: state.camera, gravity: state.gravity,
      count: state.entities.length, ids: state.entities.slice(0, 100).map(e => e.id),
    };
  }

  /** 控制当前浏览器运行时的实时物理时钟，不修改保存的 World State。 */
  async physics(input: unknown, signal?: AbortSignal) {
    const { action } = physicsSchema.parse(input);
    const status = physicsStatusSchema.parse(await this.call({ type: "play", playing: action === "play" }, 15_000, signal));
    return { action, ...status };
  }

  /** 在不改写存档的前提下清空现场回合，并从已发布基线开始新一局。 */
  async restart(signal?: AbortSignal) {
    return roundStatusSchema.parse(await this.call({ type: "restart" }, 15_000, signal));
  }

  /** 向当前视口请求审批，获批后重新核对存档修订和连接，再重建运行时。 */
  async reset(input: unknown, signal: AbortSignal) {
    const { reason } = resetSchema.parse(input);
    const writer = this.writer;
    if (!this.online) throw new Error("Open the world viewport to approve a reset");
    if (this.awaitingReset || this.busy) throw new Error("World operation in progress");
    this.awaitingReset = true;
    try {
      const { worldId, revision } = await this.current();
      if (this.writer !== writer) throw new Error("Runtime changed before approval");
      const approved = await this.call({ type: "confirm-reset", reason, revision }, RESET_APPROVAL_TIMEOUT_MS, signal);
      if (approved !== true) return { status: "declined", worldId, revision };
      if (this.busy) throw new Error("World transaction in progress");
      this.busy = true;
      try {
        return await this.publisher.withCurrent(async state => {
          if (state.revision !== revision || this.writer !== writer) {
            throw new Error("World changed after the reset was requested. Request approval for the current revision.");
          }
          signal.throwIfAborted();
          const timeout = 30_000;
          const frame = await this.call({ type: "reset", state, deadline: Date.now() + timeout }, timeout);
          return { status: "reset", worldId, revision, rendering: resetFrameSchema.parse(frame) };
        });
      } finally {
        this.busy = false;
      }
    } finally {
      this.awaitingReset = false;
    }
  }

  async patch(input:unknown) {
    if(this.busy)throw Error("World transaction in progress");
    this.busy=true;
    try {
      const {receipt,state}=await this.publisher.publish(input);
      if(!state)return receipt;
      const published={...receipt,publishedRevision:state.revision};
      if(!this.online)return {...published,activeRevision:null,activation:"offline"};
      try{
        const result=activationResult.safeParse(await this.call({type:"apply",state},60_000));
        if(result.success)return {...published,...result.data};
        const live=await this.observeRevision();
        if(live && live.revision>=state.revision)
          return {...published,activeRevision:live.revision,activation:live.activation??"current"};
        throw Error("Runtime did not confirm the published revision");
      }catch(error){
        const live=await this.observeRevision();
        return {...published,activeRevision:live?.revision??null,activation:"failed",error:String(error)};
      }
    }finally{this.busy=false;}
  }
}
