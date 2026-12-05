import { z } from "zod";
import { behaviorOptions, gameEvent, playerBinding, playState, roundState, tags } from "./game-contract.ts";
import { entityProxySchema } from "./entity-proxy.ts";

// 每个 tick 代表 1/60 秒，预览、读档重放和离线采集共用这个物理时钟。
export { TICK_RATE } from "./clock.ts";
/** 内置地面的厚度（米），地面顶面固定在 Y=0。 */
export const GROUND_THICKNESS = 0.2;

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const tickSchema = z.int().nonnegative();
const vector = z.tuple([z.number(), z.number(), z.number()]);
// 旋转使用 XYZW 单位四元数，校验时容许少量浮点误差。
const rotation = z.tuple([z.number(), z.number(), z.number(), z.number()])
  .refine((q) => Math.abs(Math.hypot(...q) - 1) < 0.001, "Expected a unit XYZW quaternion");
const positive = z.number().positive();
const unit = z.number().min(0).max(1);
// 全局重力是沿 Y 轴的加速度，单位为m/s²。
const gravitySchema = z.number().nonpositive();

// 储存 sRGB 基色及归一化的金属度、粗糙度，供预览和采样使用。
const materialSchema = z.strictObject({
  albedo: z.tuple([unit, unit, unit]),
  metallic: unit,
  roughness: unit,
});

const groundSchema = z.strictObject({ size: positive, material: materialSchema });
const groundChanges = groundSchema.partial().extend({ material: materialSchema.partial().optional() });

// 相机以 +Y 为上方向，视线需要在 XZ 平面有分量才能确定水平朝向。
const cameraFields = z.strictObject({
  position: vector,
  target: vector,
  // 垂直视场角用弧度，近远裁剪面用米。
  fovY: positive.lt(Math.PI),
  near: positive,
  far: positive,
});
export const sampledCameraSchema = cameraFields.refine((camera) => camera.far > camera.near, {
  path: ["far"],
  message: "Camera far must exceed near",
}).refine(({position,target})=>Math.hypot(...position.map((n,i)=>n-target[i]))>1e-6,"Camera direction must be nonzero");
export const cameraSchema = sampledCameraSchema.refine(({ position, target }) => Math.hypot(position[0] - target[0], position[2] - target[2]) > 1e-6, {
  path: ["target"],
  message: "Camera must look in a direction that is not parallel to its Y-up axis",
});

// shape 同时用于可见网格和碰撞形状，body 决定物体是否参与动态演化。
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const triangles = z.strictObject({
    type: z.literal("mesh"),
    positions: z.array(z.number()).min(9).max(196608),
    indices: z.array(z.int().nonnegative()).min(3).max(393216),
    normals: z.array(z.number()).max(196608).optional(),
  }).refine(m => m.positions.length % 3 === 0 && m.indices.length % 3 === 0 &&
    m.indices.every(i => i < m.positions.length / 3) && (!m.normals || m.normals.length === m.positions.length),
    "Expected complete, indexed triangles and matching vertex normals");
const shapeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("box"), size: z.tuple([positive, positive, positive]) }),
  z.strictObject({ type: z.literal("sphere"), diameter: positive }),
  triangles,
  z.strictObject({ type: z.literal("meshRef"), hash: digest }),
]);

const bodySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("static") }),
  z.strictObject({
    type: z.literal("dynamic"),
    velocity: vector,
    angularVelocity: vector.default((): [number, number, number] => [0, 0, 0]),
    mass: positive.default(1),
    friction: z.number().nonnegative().default(0.5),
    restitution: unit,
  }),
]);

export const entitySchema = z.strictObject({
  id: idSchema,
  behavior: idSchema.optional(),
  tags: tags.optional(),
  proxy: entityProxySchema.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  assetId: idSchema.optional(),
  // GLB 内容的 SHA-256，固定存档和历史回放使用的资产版本。
  assetVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  scale: z.tuple([positive, positive, positive]).optional(),
  // 碰撞盒中心和尺寸使用实体局部坐标，安装刚体时再乘以 scale。
  collisionBoxes: z.array(z.strictObject({ center: vector, size: z.tuple([positive, positive, positive]) })).min(1).max(256).optional(),
  shape: shapeSchema,
  position: vector,
  rotation: rotation.default((): [number, number, number, number] => [0, 0, 0, 1]),
  material: materialSchema,
  body: bodySchema,
});

// 记录一段连续模拟开始时的动态刚体位姿和速度，读档时从这里重放以恢复接触与休眠状态。
const physicsOriginSchema = z.strictObject({
  tick: tickSchema,
  bodies: z.array(z.strictObject({
    id: idSchema,
    position: vector,
    rotation,
    velocity: vector,
    angularVelocity: vector,
  })),
});

// schemaVersion 是存档格式版本，revision 是文件修订号，tick 是累计物理步数。
export const worldSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  worldId: idSchema,
  revision: tickSchema,
  tick: tickSchema,
  release:z.strictObject({sdk:z.literal(1),entry:digest,libraries:z.record(z.string(),digest)}).optional(),
  checkpoint:z.json().optional(),
  pendingInputs:z.array(z.object({tick:z.int().nonnegative(),value:z.json(),device:z.literal(true).optional()})).max(256).optional(),
  resources:z.record(idSchema,digest).optional(),
  gravity: gravitySchema,
  ground: groundSchema,
  camera: cameraSchema,
  entities: z.array(entitySchema),
  geometry: z.record(digest, triangles).optional(),
  modules: z.array(z.strictObject({
    id: idSchema, entry: z.string(), version: z.string().regex(/^[a-f0-9]{64}$/),
    sources: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
    entities: z.array(idSchema),
    behavior: z.strictObject({ code: z.string().max(262144), stateVersion: tickSchema, ticks: z.boolean(), ...behaviorOptions }).optional(),
    player: playerBinding.optional(),
    plugin: z.object({ role: z.enum(["client","simulation"]), code:z.string().max(262144) }).optional(),
  })).optional(),
  progress: z.record(idSchema, z.strictObject({
    behavior: idSchema, version: tickSchema, data: z.record(z.string(), z.json()), removed: z.boolean(),
    timers: z.array(z.strictObject({ tick: tickSchema, event: z.string().max(80) })).max(64),
    inputs: z.array(z.literal("interact")).max(16).optional(),
    events: z.array(gameEvent).max(256).optional(),
  })).optional(),
  physicsOrigin: physicsOriginSchema.optional(),
  play: playState.optional(),
  gameState: z.object({ data:z.record(z.string(),z.json()), inputs:z.array(z.json()).max(256), round: roundState.optional() }).optional(),
}).refine(w => {
  const modules = w.modules ?? [];
  const owners = modules.flatMap(m => m.entities);
  const ids = new Set(w.entities.map(e => e.id));
  const behaviors = new Set(modules.filter(m => m.behavior).map(m => m.id));
  const players = modules.flatMap(m => m.player ? [m.player] : []);
  if (players.length > 1 || (players.length && (ids.has("player") || !behaviors.has(players[0].behavior)))) return false;
  return (w.schemaVersion === 3 || (!w.modules && !w.geometry && !w.progress &&
    !w.entities.some(e => e.behavior || e.shape.type === "mesh" || e.shape.type === "meshRef"))) &&
    new Set(modules.map(m => m.id)).size === modules.length && new Set(modules.map(m => m.entry)).size === modules.length &&
    new Set(modules.flatMap(m=>m.plugin ? [m.plugin.role] : [])).size === modules.filter(m=>m.plugin).length &&
    new Set(owners).size === owners.length && owners.every(id => ids.has(id)) &&
    w.entities.every(e => (!e.behavior || behaviors.has(e.behavior)) &&
      (e.shape.type !== "meshRef" || Object.hasOwn(w.geometry ?? {}, e.shape.hash)) &&
      ((e.shape.type !== "mesh" && e.shape.type !== "meshRef") || e.body.type === "static" || e.collisionBoxes));
}, "Invalid module ownership, behavior binding or dynamic mesh collider").refine(({ entities }) => entities.every(e => !e.scale || e.collisionBoxes || e.shape.type !== "sphere" || (e.scale[0] === e.scale[1] && e.scale[1] === e.scale[2])), "Sphere colliders require uniform scaling").refine(({ entities }) => new Set(entities.map(({ id }) => id)).size === entities.length, {
  path: ["entities"],
  message: "Entity IDs must be unique",
}).refine(({ physicsOrigin, tick, entities }) => {
  if (!physicsOrigin) return true;

  // 重放起点必须早于当前 tick，并为当前每个动态刚体保存一条记录。
  const dynamicIds = new Set(entities.filter(({ body }) => body.type === "dynamic").map(({ id }) => id));
  const originIds = new Set(physicsOrigin.bodies.map(({ id }) => id));
  return physicsOrigin.tick < tick && originIds.size === physicsOrigin.bodies.length
    && dynamicIds.size === originIds.size && [...dynamicIds].every((id) => originIds.has(id));
}, {
  path: ["physicsOrigin"],
  message: "Physics origin must precede tick and contain one pose for each dynamic body",
});

export type WorldState = z.infer<typeof worldSchema>;
export type WorldMaterial = z.infer<typeof materialSchema>;

export function resolveShape(shape: WorldState["entities"][number]["shape"], world: WorldState) {
  return shape.type === "meshRef" ? world.geometry![shape.hash] : shape;
}

/** Verify once when importing a snapshot, never on the physics tick path. */
export async function verifyGeometry(world: WorldState) {
  for (const [hash, mesh] of Object.entries(world.geometry ?? {})) {
    const bytes = new TextEncoder().encode(JSON.stringify(mesh));
    const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(actual, b => b.toString(16).padStart(2, "0")).join("") !== hash)
      throw new Error("Geometry hash mismatch: " + hash);
  }
}

const patchSchema = z.strictObject({
  baseRevision: tickSchema,
  operations: z.array(z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("add"), entity: entitySchema }),
    z.strictObject({ type: z.literal("update"), id: idSchema, changes: entitySchema.omit({ id: true, rotation: true, material: true }).partial().extend({
      rotation: rotation.optional(), material: materialSchema.partial().optional(),
    }) }),
    z.strictObject({ type: z.literal("remove"), id: idSchema }),
    z.strictObject({ type: z.literal("upsertEntity"), entity: entitySchema }),
    z.strictObject({ type: z.literal("removeEntity"), id: idSchema }),
    z.strictObject({ type: z.literal("setGravity"), gravity: gravitySchema }),
    z.strictObject({ type: z.literal("setGround"), ground: groundChanges }),
    z.strictObject({ type: z.literal("setCamera"), camera: cameraFields.partial() }),
  ])).min(1),
});

/** 在内存中应用一批有序操作，返回通过整体验证的新修订。 */
export function applyWorldPatch(world: WorldState, input: unknown): WorldState {
  const patch = patchSchema.parse(input);
  // 事务绑定读取时的修订号，避免用旧快照覆盖刚刚提交的变更。
  if (patch.baseRevision !== world.revision) {
    throw new Error(`Revision conflict: expected ${patch.baseRevision}, found ${world.revision}`);
  }

  const next = { ...world, revision: world.revision + 1 };
  // 下一次步进会从编辑后的快照建立新的重放起点。
  delete next.physicsOrigin;
  const entities = new Map(world.entities.map((entity) => [entity.id, entity]));
  const owners = new Map(world.modules?.flatMap(m => m.entities.map(id => [id, m.entry] as const)));
  for (const operation of patch.operations) {
    const owner = owners.get("id" in operation ? operation.id : "entity" in operation ? operation.entity.id : "");
    if (owner) throw new Error("Edit the owning module: " + owner);
    switch (operation.type) {
      case "update": {
        const prior = entities.get(operation.id);
        if (!prior) throw new Error("Unknown entity: " + operation.id);
        const updated = entitySchema.parse({
          ...prior, ...operation.changes,
          material: { ...prior.material, ...operation.changes.material },
        });
        if (operation.changes.assetId && !operation.changes.assetVersion) delete updated.assetVersion;
        entities.set(operation.id, updated);
        break;
      }
      case "add":
        if (entities.has(operation.entity.id)) throw new Error("Duplicate entity: " + operation.entity.id);
      case "upsertEntity":
        entities.set(operation.entity.id, operation.entity);
        break;
      case "remove":
      case "removeEntity":
        if (!entities.delete(operation.id)) throw new Error(`Unknown entity: ${operation.id}`);
        break;
      case "setGravity":
        next.gravity = operation.gravity;
        break;
      case "setGround":
        next.ground = { ...next.ground, ...operation.ground, material: { ...next.ground.material, ...operation.ground.material } };
        break;
      case "setCamera":
        next.camera = { ...next.camera, ...operation.camera };
        break;
    }
  }

  // 按顺序执行完所有操作后校验整份快照，调用方随后才会保存。
  const values = [...entities.values()];
  const version = values.some(e => e.shape.type === "mesh" || e.shape.type === "meshRef" || e.behavior) ? 3 :
    values.some(e => e.name || e.assetId || e.scale || e.collisionBoxes || e.proxy) ? 2 : 1;
  return worldSchema.parse({ ...next, schemaVersion: Math.max(next.schemaVersion, version), entities: values });
}
