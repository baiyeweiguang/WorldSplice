import { referencePreview } from "../../../WorldAgent/skills/web-reference-research/scripts/store.ts";
import { providerLogins } from "./provider-login.ts";
import { modelCard, parseChoice } from "./models.ts";
import { grantSharedModules } from "./pi-launch.ts";
import { attachMemoryNotice } from "./memory-notice.ts";
import {loadRenderProfile,previewCapture} from "../renderer/render-profile.ts";
import {AlayaSession} from "../renderer/alaya-session.ts";
import { readRelease } from "../world/releases.ts";
import { isWorld,worldIdPattern } from "./workspace.ts";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, relative } from "node:path";
import { libraryConfig, worldRecords, worldsRoot } from "../world-library.ts";
import { RuntimeBridge } from "./runtime-bridge.ts";
import { readModel } from "../world/assets.ts";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import type { HostAdapter } from "./host.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { readJson, writeJson } from "../cli/files.ts";
import {capturePreferences} from "../renderer/capture-preferences.ts";
import { roundState, vec3 } from "../world/game-contract.ts";
import { MAX_CHAT_LENGTH, WORLD_API, type ChatObservation, type ChatStatus, type TerminalEvent } from "../browser/protocol.ts";
import { createGBufferRelay } from "./gbuffer-relay.ts";
import { livePacketLimit } from "../live-gbuffer.ts";

import { createPiChat, userText } from "./pi-chat.ts";
import { createPiTerminal } from "./pi-terminal.ts";
import { referencePrompt } from "./reference-request.ts";
import { referenceJobs } from "./reference-jobs.ts";
import { createWorld, setupTools } from "./create-workspace.ts";
import { watchWorld } from "./watch-world.ts";
const creationInput = z.strictObject({reference:z.uuid().optional(),description:z.string().trim().min(1).max(16000)});

const loopbackAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const terminalInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("resize"), cols: z.int().min(2).max(500), rows: z.int().min(2).max(200) }),
  z.strictObject({ type: z.literal("input"), data: z.string().min(1) }),
]);
const observation = z.object({
  worldId: z.string().max(64), revision: z.int().nonnegative(), tick: z.int().nonnegative(), roundId: z.uuid(),
  round: z.object(roundState.shape), playing: z.boolean(),
  camera: vec3, forward: vec3, player: vec3.optional(), selectedId: z.string().max(64).optional(),
}) satisfies z.ZodType<ChatObservation>;
const chatInput = z.object({ reference:z.strictObject({job:z.uuid(),scope:z.enum(["edit","rebuild"])}).optional(), message: z.string().trim().min(1).max(MAX_CHAT_LENGTH), observation: z.unknown().optional() });
const answerInput = z.object({ id: z.uuid(), answer: z.string().trim().min(1).max(MAX_CHAT_LENGTH) });
// 同一工作区在 RPC 聊天和原生终端之间切换，切换过程由 switching 标记。
type WorldAgent = {
  chat?: ReturnType<typeof createPiChat>;
  terminal?: ReturnType<typeof createPiTerminal>;
  switching?: boolean;
};

class RequestError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function json(response: ServerResponse, code: number, value: unknown): void {
  response.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

/** 核对回环连接、Host 和请求来源，限制预览接口的访问范围。 */
function allowRequest(request: IncomingMessage, requireOrigin = false): boolean {
  const { host, origin, "sec-fetch-site": site } = request.headers;
  if (!host || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false;
  if (!loopbackAddresses.has(request.socket.remoteAddress ?? "")) return false;
  if (site && site !== "same-origin" && site !== "none") return false;
  return origin === `http://${host}` || (!requireOrigin && origin === undefined);
}

/** Read a bounded JSON body without closing the response socket on validation errors. */
async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new RequestError(415, "请以 JSON 发送消息。");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 128 * 1024) {
      request.resume();
      throw new RequestError(413, "消息太长。");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "消息为空或格式不正确。");
  }
}

/** 为工作区服务注册世界 API，以及运行时、终端和 G-Buffer 的 WebSocket 路由。 */
export function agentApi(root: string, makeToken: () => string = randomUUID, initialize = createWorld) {
  const logins = providerLogins(join(import.meta.dirname, "provider-worker.ts"));
  const project = process.env.WORLDSPLICE_DATA_HOME || dirname(root);
  const references = referenceJobs(project);
  const drafts = join(project, "harness-data", "reference-staging");
  function prepared(workspace: string, job: string) {
    const status = references.get(workspace, job);
    if (status?.phase !== "complete" || !status.result || !existsSync(join(status.result.dir, "manifest.json"))) {
      throw new RequestError(409, "参考资料尚未就绪或已过期，请重新上传。");
    }
    return status.result;
  }
  const scoped=Boolean(process.env.WORLDSPLICE_WORLD_PARENT);
  let current=process.env.WORLDSPLICE_WORLD_ID||"";
  let worlds=process.env.WORLDSPLICE_WORLD_PARENT||worldsRoot(project);
  let managing = false;
  let mutations = 0;
  let reload = () => {};
  const clients = new Map<WebSocket, string>();
  const agents = new Map<string, WorldAgent>();
  const bridges = new Map<string, RuntimeBridge>();
  const tokens = new Map<string, string>();
  let port = 0;
  let creating = false;
  const shutdown = new AbortController();
  const setups = new Set<Promise<unknown>>();
  function track<T>(task:Promise<T>) {
    setups.add(task);
    return task.finally(()=>setups.delete(task));
  }
  function needsSetup(workspace:string){
    return Boolean(process.env.WORLDSPLICE_RESOURCES) && (
      !existsSync(join(worldRecords(project,workspace),"runtime.txt")) ||
      !existsSync(join(workspace,".world-env")) ||
      !existsSync(join(project,"harness-data/bin/WorkspaceRunner.exe")));
  }
  async function prepareTools(workspace:string){
    if(needsSetup(workspace)) {
      try { await track(setupTools(project, dirname(workspace), basename(workspace), worldRecords(project,workspace),shutdown.signal)); }
      catch(error) { console.error(error);throw new RequestError(500,"工作区工具配置失败，请检查网络和目录权限，详情见桌面日志。"); }
    }
    shutdown.signal.throwIfAborted();
  }
  function bridge(workspace: string) {
    let value = bridges.get(workspace);
    if (!value) {
      value = new RuntimeBridge(workspace, join(worldRecords(project, workspace), "patches"));
      bridges.set(workspace, value);
    }
    return value;
  }
  // 为同一工作区复用 Agent API 地址和访问令牌，交给 Pi 或在线 CLI。
  function connection(workspace: string) {
    if (!tokens.has(workspace)) tokens.set(workspace, makeToken());
    return { WORLDSPLICE_URL: "http://127.0.0.1:" + port + "/api/worlds/" + basename(workspace) + "/agent",
      WORLDSPLICE_TOKEN: tokens.get(workspace)! };
  }
  const {capture,output}=loadRenderProfile(process.env);
  const world=output.kind==="alaya" ? output.world : undefined;
  const alaya=output.kind==="alaya" ? new AlayaSession({...output,capture}):undefined;
  const sizeFor=(id:string)=>alaya && id!==world ? previewCapture:capture;
  const relay = createGBufferRelay({
    size:workspace=>sizeFor(basename(workspace)),
    offer(workspace,header,pixels){if(basename(workspace)===world)alaya?.offer(header,pixels);},
    close(workspace){if(basename(workspace)===world)alaya?.close();},
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: livePacketLimit(previewCapture) });
  const publishers = new WebSocketServer({ noServer:true, maxPayload:livePacketLimit(
    capture.width*capture.height>=previewCapture.width*previewCapture.height ? capture:previewCapture) });

  function worldAgent(workspace: string): WorldAgent {
    let agent = agents.get(workspace);
    if (!agent) {
      agent = {};
      agents.set(workspace, agent);
    }
    return agent;
  }

  /** Recognize release-based workspaces and older worlds awaiting migration. */
  async function findWorkspace(id: string): Promise<string | undefined> {
    if (!worldIdPattern.test(id)) return;
    if(scoped && id!==current)return;
    const directory=join(worlds,id);
    return isWorld(directory)?directory:undefined;
  }

  async function listWorkspaces(): Promise<string[]> {
    try {
      if(scoped)return current && await findWorkspace(current)?[current]:[];
      const entries = await readdir(worlds, { withFileTypes: true });
      const ids = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
        return await findWorkspace(name) ? name : undefined;
      }));
      return ids.filter((id) => id !== undefined).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  function busy(workspace: string) {
    const agent = agents.get(workspace);
    return references.active(workspace) || agent?.switching || agent?.chat?.busy || agent?.terminal?.busy || bridges.get(workspace)?.working;
  }

  async function disconnect(workspace: string) {
    const agent = agents.get(workspace);
    await Promise.all([agent?.chat?.close(), agent?.terminal?.close()]);
    for (const [client, cwd] of clients) if (cwd === workspace) client.terminate();
    agents.delete(workspace);
    bridges.delete(workspace);
    tokens.delete(workspace);
  }

  async function manage(request: IncomingMessage, response: ServerResponse, id?: string) {
    const input = z.object({root: z.string().min(1), next: z.string().trim().min(1).optional()}).safeParse(await readBody(request));
    if (!input.success || input.data.root !== worlds) throw new RequestError(409, "世界目录已变化，请刷新页面。");
    if (managing || creating || mutations > 1) throw new RequestError(409, "世界正在使用中，请稍后重试。");
    managing = true;
    try {
      if (id) {
        const workspace = await findWorkspace(id);
        if (!workspace) throw new RequestError(404, "世界不存在。");
        if (busy(workspace)) throw new RequestError(409, "请先结束当前世界的任务。");
        const actual = await realpath(workspace);
        if (relative(await realpath(worlds), actual) !== id) throw new RequestError(409, "世界路径已变化。");
        const records = worldRecords(project, workspace);
        await disconnect(workspace);
        references.forget(workspace);
        await rm(actual, {recursive:true, maxRetries:3});
        await rm(records, {recursive:true, force:true, maxRetries:3});
      } else {
        if (![...agents.keys(), ...bridges.keys()].every(cwd => !busy(cwd))) throw new RequestError(409, "请先结束正在运行的世界任务。");
        const next = input.data.next;
        if (!next || !isAbsolute(next)) throw new RequestError(400, "请输入 worlds 根目录的绝对路径。");
        let root: string;
        try {
          await mkdir(next, {recursive:true});
          root = await realpath(next);
        } catch { throw new RequestError(400, "无法打开或创建指定目录。"); }
        await mkdir(join(project, "harness-data"), {recursive:true});
        await Promise.all([...new Set([...agents.keys(), ...tokens.keys(), ...clients.values()])].map(disconnect));
        await writeJson(libraryConfig(project), {root});
        worlds = root;
      }
      json(response, 200, {root:worlds});
      reload();
    } finally { managing = false; }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const route = (request.url ?? "").split("?")[0];
    if (managing) throw new RequestError(409, "正在更新世界目录。");
    if (route === "/settings/models/login") {
      if (!allowRequest(request, true)) throw new RequestError(403, "本地会话访问受限");
      if (request.method !== "POST") throw new RequestError(405, "不支持的操作");
      const input = await readBody(request);
      try { json(response, 200, logins.request(input)); }
      catch { throw new RequestError(400, "登录操作无效，请重试。"); }
      return;
    }
    if (route === "/settings/models") {
      if (!allowRequest(request, request.method !== "GET")) throw new RequestError(403, "本地会话访问受限");
      if (request.method !== "GET" && request.method !== "PUT") throw new RequestError(405, "不支持的操作");
      const input = request.method === "PUT" ? await readBody(request) : undefined;
      try {
        json(response, 200, await modelCard(input === undefined ? undefined : parseChoice(input)));
      } catch {
        throw new RequestError(400, "无法读取或切换模型，请检查 Pi 全局配置。");
      }
      return;
    }
    const ref = /^(?:\/([a-z0-9_-]+))?\/references\/([a-f0-9-]{36})$/.exec(route);
    if (ref) {
      if (!allowRequest(request, request.method !== "GET")) throw new RequestError(403, "本地会话访问受限");
      const workspace = ref[1] ? await findWorkspace(ref[1]) : drafts;
      const id = ref[2];
      if (!workspace || !z.uuid().safeParse(id).success) throw new RequestError(404, "未知工作区或任务");
      if (request.method === "PUT") {
        if (references.get(workspace, id)) throw new RequestError(409, "任务 ID 已被使用");
        const params = new URLSearchParams((request.url ?? "").split("?")[1]);
        const frames = z.coerce.number().int().min(1).max(128).safeParse(params.get("frames") ?? 16);
        const res = z.coerce.number().int().min(224).max(1024).safeParse(params.get("res") ?? 504);
        if (!frames.success || !res.success) throw new RequestError(400, "无效的观测参数");
        if (!ref[1]) await mkdir(join(drafts, "output"), { recursive: true });
        const status = await references.start(workspace, id, request, frames.data, res.data);
        json(response, status.phase === "failed" ? 400 : 202, status);
        return;
      }
      if (request.method !== "GET" && request.method !== "DELETE") throw new RequestError(405, "不支持的请求方法");
      const status = request.method === "GET" ? references.get(workspace, id) : references.cancel(workspace, id);
      if (!status) throw new RequestError(404, "未知任务");
      json(response, 200, status);
      return;
    }
    if (route === "/settings/root" || request.method === "DELETE") {
      if (!allowRequest(request, request.method !== "GET")) throw new RequestError(403, "只接受本机预览页的请求。");
      if (route === "/settings/root" && request.method === "GET") { json(response, 200, scoped?{root:worlds,singleWorld:true,create:!current}:{root:worlds}); return; }
      if(scoped)throw new RequestError(409,"请从项目首页切换世界。");
      if (route === "/settings/root" && request.method === "PUT") return manage(request, response);
      const match = /^\/([a-z0-9][a-z0-9_-]{0,63})$/.exec(route);
      if (request.method === "DELETE" && match) return manage(request, response, match[1]);
      throw new RequestError(404, "未知世界接口。");
    }
    const settings=/^\/([a-z0-9_-]+)\/renderer\/preferences$/.exec(route);
    if(settings && (request.method==="GET" || request.method==="PUT")){
      if(!allowRequest(request,request.method==="PUT"))throw new RequestError(403,"只接受本机预览页的请求。");
      const workspace=await findWorkspace(settings[1]);
      if(!workspace)throw new RequestError(404,"未知世界");
      const file=join(workspace,"capture-preferences.json");
      if(request.method==="PUT"){
        const parsed=capturePreferences.safeParse(await readBody(request));
        if(!parsed.success)throw new RequestError(400,"采集设置无效");
        await writeJson(file,parsed.data);
        json(response,200,parsed.data);
      }else{
        try{json(response,200,capturePreferences.parse(await readJson(file)));}
        catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
          json(response,200,{profile:"alaya",custom:["rgb"]});}
      }
      return;
    }
    const renderer=/^\/([a-z0-9_-]+)\/renderer\/(capture|status)$/.exec(route);
    if(renderer && request.method==="GET"){
      if(!allowRequest(request))throw new RequestError(403,"Local requests only");
      if(!await findWorkspace(renderer[1]))throw new RequestError(404,"Unknown world");
      json(response,200,renderer[2]==="capture" ? sizeFor(renderer[1]) :
        (renderer[1]===world && alaya ? alaya.status:{state:"preview"}));return;
    }
    if(request.method==="PUT" && world && alaya && route==="/"+world+"/renderer/prompt"){
      const workspace=await findWorkspace(world);
      if(!allowRequest(request) || !workspace || !tokens.has(workspace) || request.headers.authorization!=="Bearer "+tokens.get(workspace))
        throw new RequestError(403,"Invalid world session");
      const input=z.strictObject({prompt:z.string().trim().min(1).max(16000)}).safeParse(await readBody(request));
      if(!input.success)throw new RequestError(400,"Expected a non-empty prompt");
      try{json(response,200,{epoch:await alaya.updatePrompt(input.data.prompt)});}
      catch(error){throw new RequestError(409,String(error));}
      return;
    }
    const nativeCreate = /^\/([a-z0-9_-]+)\/agent\/create$/.exec(route);
    if (request.method === "POST" && (nativeCreate || route === "/" || route === "")) {
      if (!allowRequest(request, !nativeCreate)) throw new RequestError(403, "只接受本机预览页的请求。");
      if (nativeCreate) {
        const workspace = await findWorkspace(nativeCreate[1]);
        if (!workspace || !tokens.has(workspace) || request.headers.authorization !== "Bearer " + tokens.get(workspace))
          throw new RequestError(403, "Invalid world session");
      }
      const input = creationInput.safeParse(await readBody(request));
      if (!input.success) throw new RequestError(400, "请填写有效的世界描述。");
      if (nativeCreate && input.data.reference) throw new RequestError(400,"请在网页中创建参考世界。");
      const reference = input.data.reference ? prepared(drafts, input.data.reference) : undefined;
      if(scoped&&current&&!nativeCreate)throw new RequestError(409,"请选择新世界的父目录。");
      if (creating) throw new RequestError(409, "正在创建另一个世界，请稍后重试。");
      creating = true;
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      response.once("close", disconnect);
      try {
        const result = await track(initialize(project, { ...(scoped&&!current&&{folderName:process.env.WORLDSPLICE_FOLDER_NAME}),description: input.data.description, ...(reference && { reference }) }, AbortSignal.any([controller.signal,shutdown.signal]), worlds, nativeCreate ? "terminal" : "chat"));
        if(scoped&&!current){current=result.id;process.send?.({type:"created",id:current});}
        if (!response.destroyed) json(response, 201, result);
      }
      catch (error) {
        console.error("创建世界失败", error);
        const detail = error instanceof Error && (error.message.startsWith("Pi ")||error.message.startsWith("世界文件夹")) ? error.message : "工作区初始化失败，请检查预览服务日志。";
        throw new RequestError(503, detail);
      } finally {
        response.off("close", disconnect);
        creating = false;
      }
      return;
    }
    const endpoint = /^\/([a-z0-9_-]+)\/agent\/(query|patch|reset|physics|restart|status)$/.exec(request.url ?? "");
    if (endpoint && request.method === "POST" && allowRequest(request)) {
      const workspace = await findWorkspace(endpoint[1]);
      if (!workspace || !tokens.has(workspace) || request.headers.authorization !== "Bearer " + tokens.get(workspace))
        throw new RequestError(403, "Invalid world session");
      try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request) {
          chunks.push(chunk); bytes += chunk.length;
          if (bytes > 256 * 1024) throw new Error("Patch too large");
        }
        const body = Buffer.concat(chunks).toString("utf8");
        const target = bridge(workspace);
        if (endpoint[2] === "status") { json(response, 200, { online: target.online }); return; }
        const input: unknown = JSON.parse(body);
        if (endpoint[2] === "reset") {
          const controller = new AbortController();
          const disconnect = () => controller.abort(new Error("The reset tool call disconnected"));
          response.once("close", disconnect);
          try {
            if (response.destroyed) disconnect();
            const result = await target.reset(input, controller.signal);
            if (!response.destroyed) json(response, 200, result);
          } finally {
            response.off("close", disconnect);
          }
        } else {
          const result = endpoint[2] === "query" ? await target.query(input)
            : endpoint[2] === "patch" ? await target.patch(input)
              : endpoint[2] === "physics" ? await target.physics(input)
                : await target.restart();
          json(response, 200, result);
        }
      } catch (error) {
        if (!response.destroyed) json(response, 409, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (!allowRequest(request, request.method !== "GET")) throw new RequestError(403, "只接受本机预览页的请求。");
    if (request.method === "GET" && (route === "/" || route === "")) {
      json(response, 200, await listWorkspaces());
      return;
    }
    const [, id] = route.split("/");
    const preview = /^\/[a-z0-9_-]+\/web-references\/(ref-[a-f0-9]{20})$/.exec(route);
    if (preview && request.method === "GET") {
      const workspace = await findWorkspace(id);
      const file = workspace && referencePreview(workspace, preview[1]);
      if (!file) throw new RequestError(404, "参考图不存在");
      response.writeHead(200, {
        "Content-Type": file.mime,
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      }).end(file.bytes);
      return;
    }
    const version=/^\/[a-z0-9_-]+\/releases\/(\d+)$/.exec(route);
    if(version && request.method==="GET"){
      const workspace=await findWorkspace(id);
      if(!workspace)throw new RequestError(404,"Unknown world");
      const release = await readRelease(workspace, Number(version[1])).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        throw new RequestError(404, "找不到该世界修订。");
      });
      json(response, 200, release); return;
    }
    if (request.method === "GET" && id && route === `/${id}/state`) {
      const workspace = await findWorkspace(id);
      if (!workspace) throw new RequestError(404, "找不到该世界工作区。");
      json(response, 200, await bridge(workspace).current());
      return;
    }
    const model = /^\/[^/]+\/assets\/([a-z0-9_-]+)(?:@([a-f0-9]{64}))?$/.exec(route);
    if (id && model && request.method === "GET") {
      const workspace = await findWorkspace(id);
      if (!workspace) throw new RequestError(404, "世界不存在");
      const bytes = await readModel(workspace, model[1], model[2]);
      response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(bytes);
      return;
    }
    if (id && route.startsWith(`/${id}/chat/`)) {
      const workspace = await findWorkspace(id);
      if (!workspace) throw new RequestError(404, "找不到该世界工作区。");
      await handleChat(workspace, route.slice(`/${id}/chat/`.length), request, response);
      return;
    }
    throw new RequestError(404, "未知世界接口。");
  }

  async function handleChat(workspace: string, action: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const agent = worldAgent(workspace);
    const opening = join(worldRecords(project, workspace), "opening.json");
    const pendingPrompt = () => existsSync(opening) ? z.object({prompt:z.string()}).parse(JSON.parse(readFileSync(opening, "utf8"))).prompt : undefined;
    if (request.method === "GET" && action === "status") {
      if (agent.terminal || agent.switching) {
        json(response, 200, { status: "terminal" } satisfies ChatStatus);
      } else {
        agent.chat ??= createPiChat(project, workspace, connection(workspace));
        const status = await agent.chat.status();
        json(response, 200, {...status, openingPrompt: userText(pendingPrompt() ?? "") || undefined});
      }
      return;
    }
    if (request.method !== "POST") throw new RequestError(404, "未知聊天接口。");
    if (action === "open") {
      if (agent.switching || agent.terminal?.busy) throw new RequestError(409, "请先结束终端里的当前操作。");
      if (agent.terminal) {
        agent.switching = true;
        try { await agent.terminal.close(); }
        finally { agent.switching = false; }
      }
      response.writeHead(204).end();
      return;
    }
    if (action === "stop") {
      const drafts = await agent.chat?.abort() ?? [];
      json(response, 200, { drafts });
      return;
    }
    if (action === "answer") {
      const input = answerInput.safeParse(await readBody(request));
      if (!input.success) throw new RequestError(400, "请填写有效的回答。");
      if (response.destroyed) return;
      const result = await agent.chat?.answer(input.data.id, input.data.answer);
      if (result === "invalid-choice") throw new RequestError(400, "请选择问题中列出的选项。");
      if (result !== "accepted") throw new RequestError(409, "此问题已结束或已收到回答。");
      response.writeHead(204).end();
      return;
    }
    if (action !== "reply" && action !== "opening" && action !== "steer") throw new RequestError(404, "未知聊天接口。");
    const input = chatInput.safeParse(await readBody(request));
    if (!input.success) throw new RequestError(400, "消息为空或格式不正确。");
    const pending = action === "opening" ? pendingPrompt() : undefined;
    if (action === "opening" && !pending) throw new RequestError(409, "初始化消息已发送。");
    const view = observation.safeParse(input.data.observation).data;
    const attachment = input.data.reference;
    if (attachment && (action !== "reply" || !allowRequest(request, true))) throw new RequestError(400,"请在新消息中发送参考资料。");
    const context = attachment ? referencePrompt(prepared(workspace, attachment.job), attachment.scope) : "";
    const message = pending ?? (input.data.message + context + (view ? "\n\n[WorldSplice observation] " + JSON.stringify(view) : ""));
    if (response.destroyed) return;
    if (agent.switching || agent.terminal) throw new RequestError(409, "请先切回聊天。");
    if (action === "steer") {
      const disposition = await agent.chat?.steer(message);
      if (disposition) json(response, 202, { disposition });
      else json(response, 409, { disposition: "idle", error: "当前回复已结束。" });
      return;
    }
    if (needsSetup(workspace)) {
      agent.switching=true;
      try { await prepareTools(workspace); grantSharedModules(project,workspace); }
      finally { agent.switching=false; }
      if(response.destroyed)return;
    }
    agent.chat ??= createPiChat(project, workspace, connection(workspace));
    if (agent.chat.busy) throw new RequestError(409, "Agent 正在回复。");
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
    response.flushHeaders();
    let awaitingFirstEvent = Boolean(pending);
    await agent.chat.prompt(message, (event) => {
      if (awaitingFirstEvent && event.type !== "error" && event.type !== "done") {
        unlinkSync(opening);
        awaitingFirstEvent = false;
      }
      if (!response.destroyed) response.write(`${JSON.stringify(event)}\n`);
    });
    response.end();
  }

  function attach(client: WebSocket, workspace: string): void {
    const agent = worldAgent(workspace);
    let terminal: ReturnType<typeof createPiTerminal> | undefined;
    const handshake = setTimeout(() => client.close(1002), 10_000).unref();
    client.on("error", () => client.terminate());
    client.once("close", () => {
      clearTimeout(handshake);
      terminal?.detach(client);
    });
    client.on("message", (data, binary) => {
      let input: z.output<typeof terminalInput>;
      try {
        if (binary) throw new Error();
        input = terminalInput.parse(JSON.parse(data.toString()));
      } catch {
        client.close(1002);
        return;
      }
      try {
        if (input.type === "input") {
          if (terminal) terminal.write(client, input.data);
          else client.close(1002);
          return;
        }
        if (terminal) {
          terminal.resize(client, input);
          return;
        }
        clearTimeout(handshake);
        if (agent.switching || agent.chat?.busy) throw new Error("请先结束 Agent 的当前回复。");
        terminal = agent.terminal;
        if (terminal) terminal.attach(client);
        else void enter(input).catch(fail);
      } catch (error) {
        fail(error);
      }
    });

    async function enter(input: { cols: number; rows: number }): Promise<void> {
      agent.switching = true;
      try {
        await agent.chat?.close();
        agent.chat = undefined;
        if (client.readyState !== client.OPEN) return;
        await prepareTools(workspace);
        if (client.readyState !== client.OPEN) return;
        terminal = createPiTerminal(project, workspace, connection(workspace), input, client, () => { agent.terminal = undefined; });
        agent.terminal = terminal;
      } finally {
        agent.switching = false;
      }
    }

    function fail(error: unknown): void {
      const reason: TerminalEvent = {
        type: "error",
        message: !terminal && error instanceof Error ? error.message : "无法连接 Pi Agent 终端。",
      };
      client.send(JSON.stringify(reason));
      client.close(1011);
    }
  }

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, id: string, action: string): Promise<void> {
    // The WebSocket carries keystrokes for a local coding agent with shell access.
    if (!allowRequest(request, action !== "gbuffer")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const workspace = await findWorkspace(id);
    if (!workspace) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (socket.destroyed || managing || dirname(workspace) !== worlds) { socket.destroy(); return; }
    const transport=action==="gbuffer/publish" ? publishers:sockets;
    transport.handleUpgrade(request, socket, head, (client) => {
      clients.set(client, workspace);
      client.once("close", () => clients.delete(client));
      if (action === "terminal") attach(client, workspace);
      else if (action === "chat/memory") attachMemoryNotice(workspace, client);
      else if (action === "runtime") {
        const directory = worldRecords(project, workspace);
        void mkdir(directory, {recursive:true}).then(() => writeJson(join(directory, "connection.json"), connection(workspace))).catch(console.error);
        bridge(workspace).attach(client);
        const stop = watchWorld(workspace, () => {
          if (client.readyState === client.OPEN) client.send("state");
        }, () => client.close(1011));
        client.once("close", stop);
        client.on("error", () => client.terminate());
        client.send("state");
      } else relay(workspace, client, action === "gbuffer/publish");
    });
  }

  return {
    busy: () => creating || mutations > 0 || references.busy() || publishers.clients.size > 0 || [...agents.keys(), ...bridges.keys()].some(busy),
    attach(server: HostAdapter) {
      server.httpServer?.once("listening", () => { const address = server.httpServer?.address(); if (address && typeof address !== "string") port = address.port; });
      reload = server.reload;
      const base = `${server.base}${WORLD_API}`;
      server.httpServer?.on("upgrade", (request, socket, head) => {
        if(server.allowUpgrade && !server.allowUpgrade(request)){socket.destroy();return;}
        const path = request.url ?? "";
        if (!path.startsWith(`${base}/`)) return;
        const [, id, ...parts] = path.slice(base.length).split("/");
        const action = parts.join("/");
        if (!id || !["runtime", "terminal", "chat/memory", "gbuffer", "gbuffer/publish"].includes(action)) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          return;
        }
        void upgrade(request, socket, head, id, action).catch((error: unknown) => {
          console.error("工作区 WebSocket 连接失败", error);
          socket.destroy();
        });
      });
      server.use(base, (request, response) => {
        const mutating = request.method !== "GET";
        if (mutating) mutations++;
        void handle(request, response).finally(() => { if (mutating) mutations--; }).catch((error: unknown) => {
          if (!(error instanceof RequestError)) console.error("Pi Agent 接口失败", error);
          if (response.destroyed) return;
          if (response.headersSent) {
            response.end();
          } else if (error instanceof RequestError) {
            json(response, error.code, { error: error.message });
          } else {
            json(response, 500, { error: "本地服务出错，详情见预览服务终端。" });
          }
        });
      });
    },
    async close() {
      await logins.close();
      shutdown.abort();
      await Promise.allSettled(setups);
      await references.close();
      alaya?.close();
      for (const client of sockets.clients) client.terminate();
      for (const client of publishers.clients) client.terminate();
      publishers.close();
      sockets.close();
      await Promise.allSettled([...agents.values()].flatMap(({ chat, terminal }) => [chat?.close(), terminal?.close()]));
      agents.clear();
    },
  };
}
