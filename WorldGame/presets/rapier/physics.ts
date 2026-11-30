import * as RAPIER from "@dimforge/rapier3d-compat";
import { BehaviorClock, type BehaviorEffects } from "./behavior.ts";
import { GameSimulation } from "./game-simulation.ts";
import type { Contact, GameEvent, Pose as ActorPose, Projectile, Vec3 } from "./game-contract.ts";
import { FIXED_DT } from "./clock.ts";
import { GROUND_THICKNESS, resolveShape, worldSchema, type WorldState } from "./state.ts";
import { EYE_OFFSET, playerContact } from "./player-volume.ts";

type Pose = NonNullable<WorldState["physicsOrigin"]>["bodies"][number];
type Entity = WorldState["entities"][number];
type DynamicBody = Extract<Entity["body"], { type: "dynamic" }>;
type RapierBody = RAPIER.RigidBody;
type RapierCollider = RAPIER.Collider;

function same(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }

/** Compare the fields that determine whether an existing rigid body can be reused. */
export function sameCollider(a: Entity, b: Entity): boolean {
  return same(a.shape, b.shape) && same(a.scale, b.scale) && same(a.collisionBoxes, b.collisionBoxes) && same(a.body, b.body);
}

function stablePoint(value: Vec3): Vec3 {
  return value.map(axis => {
    const rounded = Math.round(axis * 10_000) / 10_000;
    return Object.is(rounded, -0) ? 0 : rounded;
  }) as Vec3;
}

function stableTuple(value: { x: number; y: number; z: number }, precision = 100_000): Vec3 {
  return [value.x, value.y, value.z].map(axis => {
    const rounded = Math.round(axis * precision) / precision;
    return Object.is(rounded, -0) ? 0 : rounded;
  }) as Vec3;
}

function stableQuaternion(value: RAPIER.Rotation, precision = 1_000): [number, number, number, number] {
  return [value.x, value.y, value.z, value.w].map(axis => {
    const rounded = Math.round(axis * precision) / precision;
    return Object.is(rounded, -0) ? 0 : rounded;
  }) as [number, number, number, number];
}

function scaleFor(entity: Entity): [number, number, number] {
  return entity.scale ?? [1, 1, 1];
}

function scaledPositions(positions: number[], scale: [number, number, number]) {
  return new Float32Array(positions.map((value, index) => value * scale[index % 3]));
}

function forward(rotation: RAPIER.Rotation): Vec3 {
  // Rotate Three.js' +Z forward vector by the entity quaternion.
  const x = 0, y = 0, z = 1;
  const ix = rotation.w * x + rotation.y * z - rotation.z * y;
  const iy = rotation.w * y + rotation.z * x - rotation.x * z;
  const iz = rotation.w * z + rotation.x * y - rotation.y * x;
  const iw = -rotation.x * x - rotation.y * y - rotation.z * z;
  return [
    ix * rotation.w + iw * -rotation.x + iy * -rotation.z - iz * -rotation.y,
    iy * rotation.w + iw * -rotation.y + iz * -rotation.x - ix * -rotation.z,
    iz * rotation.w + iw * -rotation.z + ix * -rotation.y - iy * -rotation.x,
  ];
}

function positionOf(body: RapierBody): Vec3 { return stableTuple(body.translation()); }

/** Rapier-backed fixed-tick simulation used by the default WorldGame starter. */
export class PhysicsWorld {
  behavior: BehaviorClock;
  game: GameSimulation;
  readonly entities = new Map<string, RapierBody>();
  roundId = crypto.randomUUID();
  private readonly bodyIds = new WeakMap<RapierBody, string>();
  private readonly colliders = new Map<string, RapierCollider[]>();
  private readonly simulation: RAPIER.World;
  private source: WorldState;
  private origin: NonNullable<WorldState["physicsOrigin"]>;
  private currentTick: number;
  private groundBody: RapierBody;
  private groundColliders: RapierCollider[] = [];
  private playerPose?: ActorPose;
  private sequence = 0;
  private readonly shots = new Map<number, { record: Projectile; body: RapierBody; collider: RapierCollider }>();
  private hits: Extract<GameEvent, { type: "hit" }>[] = [];
  private readonly effects: BehaviorEffects = {
    force: (id, type, value) => {
      const body = this.entities.get(id);
      if (!body || body.bodyType() !== RAPIER.RigidBodyType.Dynamic) return;
      if (type === "impulse") body.applyImpulse({ x: value[0], y: value[1], z: value[2] }, true);
      else if (type === "angularVelocity") body.setAngvel({ x: value[0], y: value[1], z: value[2] }, true);
      else body.setLinvel({ x: value[0], y: value[1], z: value[2] }, true);
    },
    removed: (id, hidden) => {
      for (const collider of this.colliders.get(id) ?? []) collider.setEnabled(!hidden);
    },
    pose: id => this.actorPose(id),
    nearby: (id, tag, radius) => this.nearby(id, tag, radius),
    fire: (id, direction, speed, life) => this.fire(id, direction, speed, life),
  };

  constructor(world: WorldState) {
    this.source = world;
    this.behavior = new BehaviorClock(world);
    this.game = new GameSimulation(world);
    this.origin = (!this.behavior.active && !this.game.active && world.physicsOrigin) || {
      tick: world.tick,
      bodies: world.entities.flatMap(({ id, position, rotation, body }) => body.type === "dynamic"
        ? [{ id, position, rotation, velocity: body.velocity, angularVelocity: body.angularVelocity }]
        : []),
    };
    this.currentTick = this.origin.tick;
    this.simulation = new RAPIER.World({ x: 0, y: world.gravity, z: 0 });
    this.simulation.timestep = FIXED_DT;
    this.groundBody = this.installGround(world.ground.size);
    const poses = new Map(this.origin.bodies.map(pose => [pose.id, pose]));
    for (const entity of world.entities) this.install(entity, poses.get(entity.id));
    if (world.play) {
      this.sequence = world.play.sequence;
      this.playerPose = world.play.player;
      this.hits = world.play.hits;
      for (const record of world.play.projectiles) this.installShot(structuredClone(record));
    }
    this.advance(world.tick - this.origin.tick);
  }

  private installGround(size: number): RapierBody {
    const body = this.simulation.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -GROUND_THICKNESS / 2, 0).setUserData("ground"));
    const desc = RAPIER.ColliderDesc.cuboid(size / 2, GROUND_THICKNESS / 2, size / 2)
      .setDensity(0).setFriction(0.7).setRestitution(0).setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
    this.groundColliders = [this.simulation.createCollider(desc, body)];
    this.bodyIds.set(body, "ground");
    return body;
  }

  private colliderDescs(entity: Entity, world: WorldState = this.source): RAPIER.ColliderDesc[] {
    const scale = scaleFor(entity);
    const dynamic = entity.body.type === "dynamic";
    if (entity.collisionBoxes) {
      return entity.collisionBoxes.map(box => RAPIER.ColliderDesc.cuboid(
        box.size[0] * scale[0] / 2, box.size[1] * scale[1] / 2, box.size[2] * scale[2] / 2,
      ).setTranslation(box.center[0] * scale[0], box.center[1] * scale[1], box.center[2] * scale[2]));
    }
    const shape = resolveShape(entity.shape, world);
    if (shape.type === "box") {
      return [RAPIER.ColliderDesc.cuboid(shape.size[0] * scale[0] / 2, shape.size[1] * scale[1] / 2, shape.size[2] * scale[2] / 2)];
    }
    if (shape.type === "sphere") return [RAPIER.ColliderDesc.ball(shape.diameter * scale[0] / 2)];
    const positions = scaledPositions(shape.positions, scale);
    const indices = new Uint32Array(shape.indices);
    const convex = dynamic ? RAPIER.ColliderDesc.convexHull(positions) : null;
    const desc = convex ?? RAPIER.ColliderDesc.trimesh(positions, indices);
    if (!desc) throw new Error(`Could not build mesh collider for ${entity.id}`);
    return [desc];
  }

  private configureCollider(desc: RAPIER.ColliderDesc, body: DynamicBody | undefined) {
    return desc.setDensity(0)
      .setFriction(body?.friction ?? 0.7)
      .setRestitution(body?.restitution ?? 0)
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
  }

  private install(entity: Entity, saved?: Pose, world: WorldState = this.source): void {
    const pose = saved ?? entity;
    const dynamic = entity.body.type === "dynamic" ? entity.body : undefined;
    let desc = dynamic ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.fixed();
    desc = desc.setTranslation(...pose.position).setRotation({ x: pose.rotation[0], y: pose.rotation[1], z: pose.rotation[2], w: pose.rotation[3] }).setUserData(entity.id);
    if (dynamic) desc = desc.setAdditionalMass(dynamic.mass).setLinvel(...pose.velocity).setAngvel({ x: pose.angularVelocity[0], y: pose.angularVelocity[1], z: pose.angularVelocity[2] }).setCcdEnabled(true);
    const body = this.simulation.createRigidBody(desc);
    const colliders = this.colliderDescs(entity, world).map(collider => this.simulation.createCollider(this.configureCollider(collider, dynamic), body));
    this.entities.set(entity.id, body);
    this.bodyIds.set(body, entity.id);
    this.colliders.set(entity.id, colliders);
    if (this.behavior.removed(entity.id)) this.effects.removed(entity.id, true);
  }

  private removeBody(id: string) {
    const body = this.entities.get(id);
    if (!body) return;
    this.simulation.removeRigidBody(body);
    this.entities.delete(id);
    this.colliders.delete(id);
  }

  /** Apply a revision while retaining live poses for fields that were not explicitly edited. */
  reconcile(next: WorldState, changed: Set<string>): void {
    const sameRules = same(this.source.modules?.filter(m=>m.behavior || m.player || m.plugin?.role==="simulation"),
      next.modules?.filter(m=>m.behavior || m.player || m.plugin?.role==="simulation"));
    if (!changed.size && sameRules && this.source.gravity===next.gravity && this.source.ground.size===next.ground.size) {
      this.source={...next,physicsOrigin:undefined};
      return;
    }
    const live = new Map(this.bodyPoses().map(pose => [pose.id, pose]));
    const hidden = new Set([...this.entities.keys()].filter(id => this.behavior.removed(id)));
    // Migrations must read the latest behavior state. Configure before mutating bodies.
    this.behavior.configure(next);
    this.game.configure(next);
    this.behavior.setBaseline(next);
    this.game.setBaseline(next);
    if (this.source.gravity !== next.gravity) this.simulation.gravity = { x: 0, y: next.gravity, z: 0 };
    if (this.source.ground.size !== next.ground.size) {
      this.simulation.removeRigidBody(this.groundBody);
      this.groundBody = this.installGround(next.ground.size);
    }
    const old = new Map(this.source.entities.map(entity => [entity.id, entity]));
    const replacements = new Set(changed);
    for (const entity of next.entities) {
      const prior = old.get(entity.id);
      if (!prior || !changed.has(entity.id) || !sameCollider(prior, entity)) continue;
      replacements.delete(entity.id);
      if (same(prior.position, entity.position) && same(prior.rotation, entity.rotation)) continue;
      const body = this.entities.get(entity.id);
      if (!body) continue;
      if (!same(prior.position, entity.position)) body.setTranslation({ x: entity.position[0], y: entity.position[1], z: entity.position[2] }, true);
      if (!same(prior.rotation, entity.rotation)) body.setRotation({ x: entity.rotation[0], y: entity.rotation[1], z: entity.rotation[2], w: entity.rotation[3] }, true);
    }
    for (const id of replacements) this.removeBody(id);
    for (const entity of next.entities) {
      if (!replacements.has(entity.id)) continue;
      const prior = old.get(entity.id);
      const current = live.get(entity.id);
      const pose = prior?.body.type === "dynamic" && current && entity.body.type === "dynamic" ? {
        id: entity.id,
        position: same(prior.position, entity.position) ? current.position : entity.position,
        rotation: same(prior.rotation, entity.rotation) ? current.rotation : entity.rotation,
        velocity: same(prior.body.velocity, entity.body.velocity) ? current.velocity : entity.body.velocity,
        angularVelocity: same(prior.body.angularVelocity, entity.body.angularVelocity) ? current.angularVelocity : entity.body.angularVelocity,
      } : undefined;
      this.install(entity, pose, next);
    }
    this.source = { ...next };
    for (const id of hidden) if (this.entities.has(id) && !this.behavior.removed(id)) this.effects.removed(id, false);
    delete this.source.physicsOrigin;
    this.simulation.propagateModifiedBodyPositionsToColliders();
    this.origin = {tick:this.tick,bodies:this.bodyPoses()};
  }

  /** Restore live state onto the bodies and rule VM prepared for this revision. */
  restore(world: WorldState): void {
    const state=worldSchema.parse(world);
    const behavior=new BehaviorClock(state),game=new GameSimulation(state);
    behavior.setBaseline(this.source);
    game.setBaseline(this.source);
    this.behavior=behavior;this.game=game;
    this.currentTick=state.tick;
    this.origin={tick:state.tick,bodies:[]};
    for (const entity of state.entities) {
      const body=this.entities.get(entity.id)!;
      this.effects.removed(entity.id,behavior.removed(entity.id));
      if (entity.body.type!=="dynamic")continue;
      const [x,y,z,w]=entity.rotation;
      body.setTranslation({x:entity.position[0],y:entity.position[1],z:entity.position[2]},true);
      body.setRotation({x,y,z,w},true);
      const [vx,vy,vz]=entity.body.velocity, [ax,ay,az]=entity.body.angularVelocity;
      body.setLinvel({x:vx,y:vy,z:vz},true);
      body.setAngvel({x:ax,y:ay,z:az},true);
      this.origin.bodies.push({id:entity.id,position:entity.position,rotation:entity.rotation,
        velocity:entity.body.velocity,angularVelocity:entity.body.angularVelocity});
    }
    for (const {body} of this.shots.values())this.simulation.removeRigidBody(body);
    this.shots.clear();
    this.playerPose=state.play?.player;
    this.sequence=state.play?.sequence??0;
    this.hits=state.play?.hits??[];
    for (const projectile of state.play?.projectiles??[])this.installShot(projectile);
    this.simulation.propagateModifiedBodyPositionsToColliders();
  }

  get tick() { return this.currentTick; }
  get playerBinding() { return this.source.modules?.find(module => module.player)?.player; }
  setPlayer(pose?: ActorPose) { this.playerPose = pose; }

  restartRound(): void {
    for (const { body } of this.shots.values()) this.simulation.removeRigidBody(body);
    this.shots.clear();
    this.hits = [];
    this.sequence = 0;
    this.behavior.reset(this.source);
    this.game.reset(this.source);
    this.roundId = crypto.randomUUID();
    this.origin = {
      tick: this.source.tick,
      bodies: this.source.entities.flatMap(({ id, position, rotation, body }) => body.type === "dynamic"
        ? [{ id, position, rotation, velocity: body.velocity, angularVelocity: body.angularVelocity }]
        : []),
    };
    this.currentTick = this.origin.tick;
    for (const entity of this.source.entities) {
      const body = this.entities.get(entity.id);
      const pose = this.origin.bodies.find(item => item.id === entity.id) ?? entity;
      if (!body) { this.install(entity, pose); continue; }
      body.setTranslation({ x: pose.position[0], y: pose.position[1], z: pose.position[2] }, true);
      body.setRotation({ x: pose.rotation[0], y: pose.rotation[1], z: pose.rotation[2], w: pose.rotation[3] }, true);
      if (entity.body.type === "dynamic") {
        body.setLinvel({ x: entity.body.velocity[0], y: entity.body.velocity[1], z: entity.body.velocity[2] }, true);
        body.setAngvel({ x: entity.body.angularVelocity[0], y: entity.body.angularVelocity[1], z: entity.body.angularVelocity[2] }, true);
      }
      this.effects.removed(entity.id, false);
    }
  }

  action(action: string, phase: "pressed" | "released") {
    if (this.playerBinding && this.playerPose) this.behavior.enqueue("player", { type: "action", action, phase, tick: this.tick + 1 });
  }

  actorPose(id: string): ActorPose | undefined {
    if (id === "player" && this.playerBinding) return this.playerPose;
    const body = this.entities.get(id);
    if (!body) return;
    return { position: positionOf(body), forward: forward(body.rotation()) };
  }

  private cast(from: Vec3, to: Vec3, source: string) {
    const delta: Vec3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const length = Math.hypot(...delta);
    if (!length) return;
    const ray = new RAPIER.Ray({ x: from[0], y: from[1], z: from[2] }, { x: delta[0] / length, y: delta[1] / length, z: delta[2] / length });
    const obstacle = this.simulation.castRay(ray, length, true, undefined, undefined, undefined, this.entities.get(source));
    const hit = obstacle ? {
      id: this.bodyIds.get(obstacle.collider.parent() ?? this.groundBody),
      distance: obstacle.timeOfImpact,
      point: stablePoint([ray.origin.x + ray.dir.x * obstacle.timeOfImpact, ray.origin.y + ray.dir.y * obstacle.timeOfImpact, ray.origin.z + ray.dir.z * obstacle.timeOfImpact]),
    } : undefined;
    const player = this.playerBinding && source !== "player" && !this.behavior.removed("player") && this.playerPose;
    const distance = player ? playerContact(from, to, player.position, player.capsule?.radius, player.capsule?.height) : undefined;
    if (distance !== undefined && distance < (hit?.distance ?? Infinity)) {
      return { id: "player", point: stablePoint([from[0] + delta[0] / length * distance, from[1] + delta[1] / length * distance, from[2] + delta[2] / length * distance]) };
    }
    if (hit?.id) return { id: hit.id, point: hit.point };
  }

  private nearby(source: string, tag: string, radius: number): Contact[] {
    const pose = this.actorPose(source);
    if (!pose) return [];
    const ids = this.source.entities.filter(entity => entity.tags?.includes(tag)).map(entity => entity.id);
    if (this.playerBinding?.tags?.includes(tag)) ids.push("player");
    const result: Contact[] = [];
    for (const id of ids) {
      if (id === source || this.behavior.removed(id)) continue;
      const target = this.actorPose(id);
      if (!target) continue;
      const dx = pose.position[0] - target.position[0], dy = pose.position[1] - target.position[1], dz = pose.position[2] - target.position[2];
      if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
      const first = this.cast(pose.position, target.position, source);
      result.push({ id, position: target.position, visible: !first || first.id === id });
    }
    return result;
  }

  visibleFrom(from: Vec3, target: string) {
    const pose = this.actorPose(target);
    if (!pose) return false;
    const hit = this.cast(from, pose.position, "player");
    return !hit || hit.id === target;
  }

  private fire(source: string, direction: Vec3, speed: number, life: number) {
    const pose = this.actorPose(source);
    const length = Math.hypot(...direction);
    if (!pose || length < 1e-5 || this.shots.size >= 128) return;
    const origin: Vec3 = [...pose.position];
    if (source === "player") {
      const offset = pose.launchOffset ?? [0, EYE_OFFSET, 0];
      for (let index = 0; index < 3; index++) origin[index] += offset[index];
    }
    this.installShot({ id: ++this.sequence, source, position: origin, velocity: direction.map(axis => axis / length * speed) as Vec3, expires: this.tick + life });
  }

  private installShot(record: Projectile) {
    const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(...record.position).setLinvel(...record.velocity).setAdditionalMass(0.15).setCcdEnabled(true).setUserData("projectile");
    const body = this.simulation.createRigidBody(desc);
    const collider = this.simulation.createCollider(RAPIER.ColliderDesc.ball(0.045).setDensity(0).setFriction(0.5).setRestitution(0.2), body);
    collider.setCollisionGroups(0);
    collider.setSolverGroups(0);
    this.shots.set(record.id, { record, body, collider });
  }

  private resolveShots() {
    this.hits = [];
    for (const [id, shot] of this.shots) {
      const next = positionOf(shot.body);
      const first = this.cast(shot.record.position, next, shot.record.source);
      if (first?.id) {
        const event = { type: "hit" as const, id, source: shot.record.source, target: first.id, point: first.point, tick: this.tick };
        this.hits.push(event);
        this.behavior.enqueue(first.id, event);
      }
      if (first || this.tick >= shot.record.expires) {
        this.simulation.removeRigidBody(shot.body);
        this.shots.delete(id);
      } else {
        shot.record.position = next;
        shot.record.velocity = stableTuple(shot.body.linvel());
      }
    }
  }

  get projectiles() { return [...this.shots.values()].map(shot => shot.record); }
  gameSnapshot() {
    return structuredClone({ sequence: this.sequence, projectiles: this.projectiles, ...(this.playerPose ? { player: this.playerPose } : {}), hits: this.hits, round: this.game.round });
  }

  private bodyPoses():Pose[] {
    return this.source.entities.flatMap(entity => {
      if (entity.body.type !== "dynamic") return [];
      const body = this.entities.get(entity.id)!;
      return [{ id: entity.id, position: positionOf(body), rotation: stableQuaternion(body.rotation()), velocity: stableTuple(body.linvel()), angularVelocity: stableTuple(body.angvel()) }];
    });
  }

  liveState() {
    const bodies=this.bodyPoses();
    return { bodies, progress: this.behavior.checkpoint(), ...this.gameSnapshot(), ...(this.game.active ? { game: structuredClone(this.game.data) } : {}) };
  }

  /** Keep static scene and collision definitions in the release instead of the live checkpoint. */
  checkpoint() {
    const entities=this.bodyPoses().map(({id,position,rotation,velocity,angularVelocity})=>({
      id,position,rotation,body:{type:"dynamic" as const,velocity,angularVelocity},
    }));
    return {entities,gameState:this.game.active?this.game.checkpoint():undefined,progress:this.behavior.checkpoint(),
      play:this.playerBinding || this.game.active || this.sequence?this.gameSnapshot():undefined};
  }

  advance(ticks: number): void {
    if (this.game.takeRestart()) this.restartRound();
    if (this.game.active && this.game.round.phase !== "playing") return;
    const end = this.currentTick + ticks;
    if (!Number.isSafeInteger(ticks) || ticks < 0 || !Number.isSafeInteger(end)) throw new Error("Invalid physics tick count");
    while (this.currentTick < end) {
      if (this.game.active) {
        const step = this.game.step(this.tick + 1, this.source, this.playerPose, (from, to, ignore) => this.cast(from, to, ignore), this.behavior.checkpoint());
        if (step) {
          if (step.player !== undefined) this.setPlayer(step.player ?? undefined);
          for (const event of step.actions ?? []) this.action(event.action, event.phase as "pressed" | "released");
        }
        if (this.game.round.phase !== "playing") break;
      }
      const gameplay = Boolean(this.playerBinding);
      if (!gameplay) this.behavior.step(this.currentTick + 1, this.effects);
      this.simulation.step();
      this.currentTick++;
      if (gameplay || this.shots.size || this.hits.length) this.resolveShots();
      if (gameplay) this.behavior.step(this.currentTick, this.effects);
    }
  }

  snapshot(): WorldState {
    const entities = this.source.entities.map(entity => {
      if (entity.body.type === "static") return entity;
      const body = this.entities.get(entity.id)!;
      return {
        ...entity,
        position: positionOf(body),
        rotation: stableQuaternion(body.rotation()),
        body: { ...entity.body, velocity: stableTuple(body.linvel()), angularVelocity: stableTuple(body.angvel()) },
      };
    });
    const progress = this.behavior.checkpoint();
    const keepProgress = Boolean(this.source.modules || this.source.progress || Object.keys(progress).length);
    const result = {
      ...this.source,
      schemaVersion: keepProgress ? 3 : this.source.schemaVersion,
      tick: this.tick,
      entities,
      physicsOrigin: !this.behavior.active && !this.game.active && this.tick > this.origin.tick ? this.origin : undefined,
      gameState: this.game.active ? this.game.checkpoint() : undefined,
      ...(keepProgress ? { progress } : {}),
      play: this.playerBinding || this.game.active || this.sequence ? this.gameSnapshot() : undefined,
    };
    return worldSchema.parse(result);
  }

  dispose() { this.simulation.free(); }
}
