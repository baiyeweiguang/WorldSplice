/** Public authoring contract for imports from @worldsplice/sdk. */
export type Vec3 = [number, number, number];
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type RoundState = { phase: "playing" | "won" | "lost"; result: "victory" | "defeat" | null };
export interface Entity {
  name?: string;
  position: Vec3;
  scale?: Vec3;
  rotation?: [number, number, number, number];
  assetId?: string;
  behavior?: string;
  tags?: string[];
  proxy?: { semanticClass: string; bbox?: { center: Vec3; halfSize: Vec3 } };
  shape?: { type: "box"; size: Vec3 } | { type: "sphere"; diameter: number } |
    { type: "mesh"; positions: number[]; indices: number[]; normals?: number[] };
  material?: { albedo: Vec3; metallic: number; roughness: number };
  body?: { type: "static" } | { type: "dynamic"; velocity: Vec3; restitution: number; mass?: number; friction?: number; angularVelocity?: Vec3 };
  collisionBoxes?: { center: Vec3; size: Vec3 }[];
}
export interface BuildContext {
  entity(key: string, entity: Entity): void;
  player(binding: { behavior: string; tags?: string[] }): void;
}
export interface BehaviorContext {
  id: string;
  tick: number;
  position: Vec3;
  forward: Vec3;
  nearby: ReadonlyArray<{ id: string; position: Vec3; visible: boolean }>;
  fire(direction: Vec3, speed: number, lifetimeTicks: number): void;
  state: Record<string, Json>;
  impulse(value: Vec3): void;
  velocity(value: Vec3): void;
  angularVelocity(value: Vec3): void;
  remove(): void;
  after(ticks: number, event: string): void;
}
export interface SimulationContext {
  dt: number; tick: number; camera: { position: Vec3; target: Vec3 }; gravity: number;
  data: Record<string, Json>; inputs: Json[]; player?: { position: Vec3; forward: Vec3 };
  progress: Record<string, { data: Record<string, Json>; removed: boolean }>;
  round: RoundState;
  raycast(from: Vec3, to: Vec3, ignore?: string): { point: Vec3 } | null;
}
export interface SimulationResult {
  data: Record<string, Json>; player?: { position: Vec3; forward: Vec3 } | null;
  actions?: { action: string; phase: "pressed" | "released" }[]; round?: RoundState;
}
export declare function defineSimulation(definition: { step(ctx: SimulationContext): SimulationResult }): typeof definition;
export declare function defineWorldModule(definition: { id: string; build(ctx: BuildContext): void }): typeof definition;
export declare function defineBehavior(definition: {
  id: string;
  stateVersion: number;
  initialState?: Record<string, Json>;
  sense?: { tag: string; radius: number };
  bar?: { anchor: "screen" | "entity"; label: string; value: string; maximum: string; offsetY?: number; visibleWhen?: string };
  onHit?(ctx: BehaviorContext, event: {type:"hit"; id:number; source:string; target:string; point:Vec3; tick:number}): void;
  onAction?(ctx: BehaviorContext, event: {type:"action"; action:string; phase:"pressed"|"released"; tick:number}): void;
  onTick?(ctx: BehaviorContext): void;
  onEvent?(ctx: BehaviorContext, event: string): void;
  migrateState?(state: Record<string, Json>, from: number): Record<string, Json>;
}): typeof definition;
