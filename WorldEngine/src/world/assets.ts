import { entitySchema } from "./state.ts";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

const defaults = entitySchema.pick({ shape: true, body: true, material: true, collisionBoxes: true });
// 资产 ID 映射到工作区内的 GLB 文件和可选的实例默认值。
const registry = z.record(z.string(), z.strictObject({ file: z.string().min(1), defaults: defaults.optional() }));

export async function readRegistry(workspace: string) {
  const root = await realpath(workspace);
  const folder = await assetFile(root, "assets");
  const file = await assetFile(folder, "registry.json");
  return registry.parse(JSON.parse(await readFile(file, "utf8")));
}

/** 为新增或覆盖的资产实体补全默认属性，操作中显式提供的字段优先。 */
export async function expandAssetAdds(workspace: string, operations: unknown[]): Promise<unknown[]> {
  let registry: ReturnType<typeof readRegistry> | undefined;
  return Promise.all(operations.map(async raw => {
    const add = z.object({type: z.enum(["add", "upsertEntity"]), entity: z.looseObject({ assetId: z.string() })}).safeParse(raw);
    if (!add.success) return raw;
    const entries = await (registry ??= readRegistry(workspace));
    const entity = add.data.entity;
    return { ...add.data, entity: { ...entries[entity.assetId]?.defaults, ...entity } };
  }));
}

/** 按解析后的真实路径检查文件是否位于资产根目录内。 */
async function assetFile(root: string, name: string): Promise<string> {
  const path = await realpath(resolve(root, name));
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("Asset outside workspace");
  return path;
}

/** 按注册表加载当前 GLB，指定版本时读取并校验已发布的内容副本。 */
export async function readModel(workspace: string, id: string, version?: string): Promise<Buffer> {
  const root = await realpath(workspace);
  if (version) {
    if (!/^[a-f0-9]{64}$/.test(version)) throw new Error("Invalid asset version");
    const bytes = await readFile(await assetFile(root, ".worldsplice/assets/" + version + ".bin"));
    if (createHash("sha256").update(bytes).digest("hex") !== version) throw new Error("Asset version mismatch");
    return bytes;
  }
  const folder = await assetFile(root, "assets");
  const entries = await readRegistry(root);
  const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
  if (!entry || !entry.file.toLowerCase().endsWith(".glb")) throw new Error("Unknown GLB asset");
  const file = await assetFile(folder, entry.file);
  if ((await stat(file)).size > 64 * 1024 * 1024) throw new Error("GLB exceeds 64 MiB");
  const bytes = await readFile(file);
  if (bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Error("Invalid GLB");
  const json = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)));
  if ([...(json.buffers ?? []), ...(json.images ?? [])].some(part => part.uri !== undefined) ||
      json.extensionsRequired?.some((name:string)=>!["KHR_materials_unlit","EXT_texture_webp"].includes(name))) {
    throw new Error("Expected a self-contained GLB with supported extensions");
  }
  return bytes;
}

/** 按内容哈希保存 GLB，使存档和撤销记录可引用固定的资产版本。 */
export async function publishModel(workspace: string, id: string): Promise<string> {
  const bytes = await readModel(workspace, id);
  return freezeBytes(workspace, bytes);
}

export async function freezeBytes(workspace:string, bytes:Buffer) {
  const version = createHash("sha256").update(bytes).digest("hex");
  const directory = join(workspace, ".worldsplice", "assets");
  await mkdir(directory, { recursive: true });
  const checked = await assetFile(await realpath(workspace), ".worldsplice/assets");
  const file = join(checked, version + ".bin");
  const temp=join(checked,randomUUID()+".tmp");
  await writeFile(temp,bytes,{flag:"wx",flush:true});
  try{await link(temp,file);}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;
    await readModel(workspace,"",version);
  } finally {await unlink(temp);}
  return version;
}
