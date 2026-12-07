import { Matrix4, Object3D, Quaternion, Skeleton, Vector3, type Scene } from "three";
import { jointTopologySchema, entityCaptureId, MAX_ENTITY_INDEX, MAX_PROXY_BYTES, packBoxes, packSkeletons,
  type BoxSample, type CaptureEntity, type EntityRegistrySnapshot, type SkeletonSample } from "../proxy-channels.ts";
import type { LiveChannel, StructurePayloads } from "../capture-channels.ts";
import { entityProxySchema } from "../world/entity-proxy.ts";
import type { EntityRegistration } from "../world/client-sdk.d.ts";
import type { WorldState } from "../world/state.ts";

type Joint = { name: string; node: Object3D; parent: number };
type Registration = Omit<EntityRegistration, "skeleton"> & { joints?: Joint[] };
type RootStatus = "visible" | "hidden" | "view-only" | "detached";

function bindJoints(skeleton: NonNullable<EntityRegistration["skeleton"]>): Joint[] {
  let joints: ReadonlyArray<Joint>;
  if (skeleton instanceof Skeleton) {
    const indices = new Map<Object3D, number>(skeleton.bones.map((bone, index) => [bone, index]));
    joints = skeleton.bones.map((node, i) => {
      let parent = -1;
      for (let ancestor = node.parent; ancestor && parent === -1; ancestor = ancestor.parent)
        parent = indices.get(ancestor) ?? -1;
      return { name: node.name || "joint-" + i, node, parent };
    });
  } else joints = skeleton;
  jointTopologySchema.parse(joints.map(({ name, parent }) => ({ name, parent })));
  if (new Set(joints.map(joint => joint.node)).size !== joints.length ||
    joints.some(joint => !(joint.node instanceof Object3D))) throw Error("Expected distinct Three.js joint nodes");
  return joints.map(joint => ({ ...joint }));
}

function boxPose({ bbox, root }: Registration, index: number): BoxSample | undefined {
  if (!bbox) return;
  const matrix = root.matrixWorld;
  const x = new Vector3().setFromMatrixColumn(matrix, 0);
  const y = new Vector3().setFromMatrixColumn(matrix, 1);
  const z = new Vector3().setFromMatrixColumn(matrix, 2);
  const scale = [x.length(), y.length(), z.length()];
  if (scale.some(value => !Number.isFinite(value) || value === 0)) return;
  x.divideScalar(scale[0]); y.divideScalar(scale[1]); z.divideScalar(scale[2]);
  if (Math.max(Math.abs(x.dot(y)), Math.abs(x.dot(z)), Math.abs(y.dot(z))) > 1e-5) return;
  // Keep the transformed forward axis even when the object has a mirrored scale.
  if (new Vector3().crossVectors(x, y).dot(z) < 0) x.negate();
  const center = new Vector3().fromArray(bbox.center).applyMatrix4(matrix).toArray();
  const halfSize = new Vector3().fromArray(bbox.halfSize).multiply(new Vector3().fromArray(scale)).toArray();
  if (!center.every(value => Number.isFinite(Math.fround(value))) ||
    !halfSize.every(value => Number.isFinite(Math.fround(value)) && Math.fround(value) > 0)) return;
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z)).normalize().toArray();
  return { index, center, rotation, halfSize };
}

function skeletonPose(entry: Registration, index: number): SkeletonSample | undefined {
  if (!entry.joints) return;
  const joints: SkeletonSample["joints"] = [];
  const position = new Vector3();
  for (const { node } of entry.joints) {
    let ancestor: Object3D | null = node;
    while (ancestor && ancestor !== entry.root) ancestor = ancestor.parent;
    if (!ancestor) return;
    const point = position.setFromMatrixPosition(node.matrixWorld).toArray();
    if (!point.every(value => Number.isFinite(Math.fround(value)))) return;
    joints.push(point);
  }
  return { index, joints };
}

/** Binds a scene object's metadata and pose to the same ID used by its semantic pixels. */
export class EntityRegistry {
  private readonly scene: Scene;
  private registrations = new Map<string, Registration>();
  private roots = new Map<Object3D, string>();
  private declared = new Map<string, Registration>();
  private declaredRoots = new Map<Object3D, string>();
  private ambiguous = new Set<string>();
  private legacy = new Map<string, string | undefined>();
  private present = new Set<string>();
  private indices = new Map<string, number>();
  private snapshot: EntityRegistrySnapshot = { revision: 0, entities: [] };
  private dirty = true;
  private offline?: { groups: string[]; classes: Record<string, string>; indices: Map<string, number> };
  private readonly errors = new Map<string, string>();

  constructor(scene: Scene) { this.scene = scene; }

  register({ id, root, semanticClass, bbox, skeleton }: EntityRegistration) {
    try {
      entityCaptureId.parse(id);
      if (id !== id.trim()) throw Error("Entity ID needs to be trimmed");
      if (!(root instanceof Object3D) || root === this.scene) throw Error("Expected a Three.js entity root");
      if (this.registrations.has(id)) throw Error("Duplicate registered entity ID " + id);
      if (this.roots.has(root)) throw Error("Root is already registered as " + this.roots.get(root));
      const proxy = entityProxySchema.parse({ semanticClass, bbox });
      const entry: Registration = { id, root, ...proxy, joints: skeleton ? bindJoints(skeleton) : undefined };
      this.registrations.set(id, entry);
      this.roots.set(root, id);
      this.errors.delete(id);
      this.dirty = true;
      return { dispose: () => {
        if (this.registrations.get(id) !== entry) return;
        this.registrations.delete(id);
        this.roots.delete(root);
        this.dirty = true;
      } };
    } catch (error) {
      if (typeof id === "string" && id.length > 0 && id.length <= 256 && this.errors.size < 100)
        this.errors.set(id, String(error));
      throw error;
    }
  }

  checkpoint() { return new Map(this.registrations); }

  restore(registrations: Map<string, Registration>) {
    this.registrations = registrations;
    this.roots = new Map([...registrations].map(([id, entry]) => [entry.root, id]));
    this.dirty = true;
  }

  bindWorld(entities: readonly Pick<WorldState["entities"][number], "id" | "proxy">[]) {
    const proxies = new Map(entities.flatMap(({ id, proxy }) => proxy ? [[id, proxy] as const] : []));
    this.declared.clear();
    this.declaredRoots.clear();
    this.ambiguous.clear();
    this.legacy = new Map(entities.map(({ id, proxy }) => [id, proxy?.semanticClass]));
    this.scene.traverse(object => {
      const { userData } = object;
      for (const key of [userData.semanticGroup, userData.entityId]) {
        if (typeof key === "string" && key.length > 0 && key.length <= 256 && !this.legacy.has(key))
          this.legacy.set(key, undefined);
      }
      const id: unknown = userData.entityId;
      if (typeof id !== "string") return;
      const proxy = proxies.get(id);
      if (!proxy || this.ambiguous.has(id)) return;
      const prior = this.declared.get(id);
      if (prior) {
        // A frozen starter may repeat the entity tag on its child meshes.
        for (let ancestor = object.parent; ancestor; ancestor = ancestor.parent) {
          if (ancestor === prior.root) return;
        }
        this.ambiguous.add(id);
        this.declared.delete(id);
        this.declaredRoots.delete(prior.root);
      } else {
        this.declared.set(id, { id, root:object, ...proxy });
        this.declaredRoots.set(object, id);
      }
    });
    this.offline = undefined;
    this.dirty = true;
  }

  private rootStatus(root: Object3D): RootStatus {
    let hidden = false, excluded = false;
    for (let node: Object3D | null = root; node; node = node.parent) {
      hidden ||= !node.visible;
      excluded ||= !!node.userData.viewOnly;
      if (node === this.scene) return excluded ? "view-only" : hidden ? "hidden" : "visible";
    }
    return "detached";
  }

  private refresh() {
    const declarations = [...this.declared.values()].filter(({ id, root }) =>
      !this.registrations.has(id) && !this.roots.has(root));
    const entries = [...this.registrations.values(), ...declarations].map(entry => ({
      entry, status: this.rootStatus(entry.root),
    }));
    const present = new Set(entries.filter(({ status }) => status === "visible" || status === "hidden")
      .map(({ entry }) => entry.id));
    if (this.dirty || present.size !== this.present.size || [...present].some(id => !this.present.has(id))) {
      const active = new Map<string, Omit<CaptureEntity, "index">>();
      for (const [id, semanticClass] of this.legacy) active.set(id, { id, semanticClass, bbox: false });
      for (const { entry } of entries) {
        if (!present.has(entry.id)) continue;
        const { id, semanticClass, bbox, joints } = entry;
        active.set(id, { id, semanticClass, bbox: !!bbox, joints: joints?.map(({ name, parent }) => ({ name, parent })) });
      }
      if (active.size >= MAX_ENTITY_INDEX) throw Error("Semantic IDs exceed uint16 capacity");
      const indices = new Map([...this.indices].filter(([id]) => active.has(id)));
      const assigned = new Set(indices.values());
      let next = 2;
      for (const id of [...active.keys()].sort()) {
        if (indices.has(id)) continue;
        while (assigned.has(next)) next++;
        indices.set(id, next++);
      }
      const entities = [...indices].map(([id, index]) => ({ ...active.get(id)!, index })).sort((a, b) => a.index - b.index);
      if (JSON.stringify(entities) !== JSON.stringify(this.snapshot.entities))
        this.snapshot = { revision: this.snapshot.revision + 1, entities };
      this.indices = indices;
      this.present = present;
      this.dirty = false;
    }
    return entries;
  }

  semanticId(object: Object3D, indices = this.indices) {
    let legacy: string | undefined;
    for (let node: Object3D | null = object; node; node = node.parent) {
      const id = this.registeredId(node);
      if (id !== undefined) return indices.get(id) ?? 1;
      const key = node.userData.semanticGroup ?? node.userData.entityId;
      if (legacy === undefined && typeof key === "string") legacy = key;
    }
    return legacy === undefined ? 1 : indices.get(legacy) ?? 1;
  }

  private registeredId(root: Object3D) {
    const explicit = this.roots.get(root);
    if (explicit !== undefined) return explicit;
    const declared = this.declaredRoots.get(root);
    if (declared !== undefined && !this.registrations.has(declared)) return declared;
  }

  offlineSemantic() {
    if (!this.offline) {
      this.refresh();
      const groups = [...this.indices.keys()].sort();
      const classes = Object.fromEntries(this.snapshot.entities.map(e => [e.id, e.semanticClass ?? "unknown"]));
      this.offline = { groups, classes, indices: new Map(groups.map((id, i) => [id, i + 2])) };
    }
    const { groups, classes, indices } = this.offline;
    return { groups, classes, id: (object: Object3D) => this.semanticId(object, indices) };
  }

  sample(channels: readonly LiveChannel[]) {
    const entries = this.refresh();
    const boxes: BoxSample[] = [], skeletons: SkeletonSample[] = [];
    const wantBoxes = channels.includes("bbox3d"), wantSkeletons = channels.includes("skeleton3d");
    if (wantBoxes || wantSkeletons) {
      for (const { entry, status } of entries) {
        if (status !== "visible") continue;
        const index = this.indices.get(entry.id)!;
        if (wantBoxes) {
          const box = boxPose(entry, index);
          if (box) boxes.push(box);
        }
        if (wantSkeletons) {
          const pose = skeletonPose(entry, index);
          if (pose) skeletons.push(pose);
        }
      }
    }
    const structure: StructurePayloads = {};
    if (wantBoxes) structure.bbox3d = packBoxes(boxes.sort((a, b) => a.index - b.index));
    if (wantSkeletons) structure.skeleton3d = packSkeletons(skeletons.sort((a, b) => a.index - b.index));
    if (Object.values(structure).reduce((sum, channel) => sum + channel.bytes.byteLength, 0) > MAX_PROXY_BYTES)
      throw Error("Entity poses exceed the frame budget");
    return { registry: this.snapshot, structure };
  }

  inspect(id?: string) {
    const entries = this.refresh().filter(({ entry }) => id === undefined || entry.id === id);
    const bound = new Set(entries.map(({ entry }) => entry.id));
    const legacy = this.snapshot.entities.filter(entry => this.legacy.has(entry.id) &&
      !bound.has(entry.id) && (id === undefined || entry.id === id));
    const diagnostics = [...this.errors].filter(([key]) => id === undefined || key === id)
      .map(([key, error]) => ({ id: key, error }));
    for (const key of this.ambiguous) {
      if ((id === undefined || key === id) && !this.registrations.has(key))
        diagnostics.push({ id:key, error:"Multiple nodes use this entity ID. Register their common root explicitly." });
    }
    const registered = entries.slice(0, 100).map(({ entry, status }) => {
      const index = this.present.has(entry.id) ? this.indices.get(entry.id)! : undefined;
      const errors: string[] = [];
      if (status === "detached" || status === "view-only") errors.push("Entity root is " + status);
      else {
        if (entry.bbox && !boxPose(entry, index!)) errors.push("Box needs a finite, non-sheared world transform");
        if (entry.joints && !skeletonPose(entry, index!)) errors.push("Joints must stay under the entity root and have finite poses");
      }
      for (const error of errors) diagnostics.push({ id: entry.id, error });
      return { id: entry.id, index, semanticClass: entry.semanticClass, bbox: !!entry.bbox,
        joints: entry.joints?.length ?? 0, status, source: this.registrations.has(entry.id) ? "registered" : "declared" };
    });
    const entities = [...registered,...legacy.slice(0, 100 - registered.length).map(entry => ({
      id: entry.id, index: entry.index, semanticClass: entry.semanticClass ?? "unknown",
      bbox: false, joints: 0, status: "unavailable", source: "legacy",
    }))];
    const count = entries.length + legacy.length;
    return { registryRevision: this.snapshot.revision, count, truncated: count > entities.length, entities, diagnostics };
  }
}
