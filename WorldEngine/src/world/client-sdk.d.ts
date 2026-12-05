/** Type-only API for a published game/client.ts inside the Three.js iframe. */
import type { BufferGeometry, Mesh, Object3D, PerspectiveCamera, Scene, Skeleton } from "three";
import type { Entity, Json, Vec3 } from "@worldsplice/sdk";

export interface ClientFrame {
  bodies?:Array<{id:string;position:Vec3;rotation:[number,number,number,number];velocity?:Vec3;angularVelocity?:Vec3}>;
  player?:{position:Vec3;forward:Vec3};
  game?:Record<string,Json>;
  [field:string]:Json|undefined;
}
export interface EntityRegistration {
  /** Stable identity within the world. Children inherit the nearest registered root. */
  id: string;
  root: Object3D;
  semanticClass: string;
  /** Optional box in root-local metres. Use local +Z as forward for oriented subjects. */
  bbox?: { center: Vec3; halfSize: Vec3 };
  /** Bind animated bones or list procedural joints. A root joint has parent -1. */
  skeleton?: Skeleton | ReadonlyArray<{ name: string; node: Object3D; parent: number }>;
}
export interface EntityRegistrationHandle {
  /** Remove this registration when its scene object despawns. Safe to call twice. */
  dispose(): void;
}
export interface WorldClientApi {
  canvas:HTMLCanvasElement;
  /** True when the preview can deliver deviceInput events across a client replacement. */
  hostInput?:boolean;
  libraries:Record<string,unknown>;
  checkpoint?:Json;
  registerEntity(entity: EntityRegistration): EntityRegistrationHandle;
  captureGeometry(mesh:Mesh,proxy:BufferGeometry):void;
  viewOnly(object:Object3D):void;
  scene:Scene;
  camera:PerspectiveCamera;
  /** Invalidate temporal capture history at a discontinuous camera cut. */
  cameraCut():void;
  assets:Record<string,ArrayBuffer>;
  world:{
    worldId:string;revision:number;tick:number;gravity:number;
    ground:{size:number;material:Surface};
    camera:{position:Vec3;target:Vec3;fovY:number;near:number;far:number};
    entities:Array<Omit<Entity,"shape"> & {id:string;assetVersion?:string;shape:NonNullable<Entity["shape"]>|{type:"meshRef";hash:string}}>;
    geometry?:Record<string,Extract<NonNullable<Entity["shape"]>,{type:"mesh"}>>;
    gameState?:{data:Record<string,Json>};
  };
  input(event:Json):void;
  surface(mesh:Mesh,material:Surface):void;
}
export interface Surface { albedo:Vec3;metallic:number;roughness:number }
export type DeviceInput =
  | {type:"key";code:string;pressed:boolean}
  | {type:"button";button:number;pressed:boolean}
  | {type:"look";dx:number;dy:number}
  | {type:"clear"}
  | {type:"held";keys:string[];buttons:number[]};
export interface RevisionUpdate<World=WorldClientApi["world"]> {
  previous:World;
  next:World;
  assets:Record<string,ArrayBuffer>;
  signal:AbortSignal;
}
export interface PreparedRevision {
  /** Apply the prepared changes synchronously at the committed tick. */
  commit():void;
  /** Release unused resources, or roll back changes if the commit or its first draw fails. */
  discard():void;
}
export interface RestoreContext {
  tick:number;
  fromRevision:number;
  toRevision:number;
}
export interface WorldView {
  syncScene():void;
  /** Export state at a committed tick. A client with restore may be saved before its next draw. */
  save?():Json;
  restore?(checkpoint:Json|undefined,context:RestoreContext):void;
  prepareRevision?(update:RevisionUpdate):PreparedRevision|undefined|Promise<PreparedRevision|undefined>;
  /** Translate a host device event before step(). Only hosted previews use this hook. */
  deviceInput?(event:DeviceInput):Json|undefined;
  dispose?():void;
  step(dt:number,tick:number,inputs:Json[]):void;
  observe():ClientFrame;
  overlay?(ctx:CanvasRenderingContext2D,width:number,height:number):void;
}
export interface WorldClient {mount(api:WorldClientApi):WorldView|Promise<WorldView>}

