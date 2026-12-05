import type {PerspectiveCamera, Scene, Mesh} from "three";
import type {Entity,Vec3} from "@worldsplice/sdk";
import type {WorldClientApi} from "@worldsplice/client";
export type Material={albedo:Vec3;metallic:number;roughness:number};
export type Shape=NonNullable<Entity["shape"]>|{type:"meshRef";hash:string};
export type Item=Omit<Entity,"material"|"shape"|"rotation"|"body">&{
  id:string;material:Material;shape:Shape;assetVersion?:string;
  rotation:NonNullable<Entity["rotation"]>;body:NonNullable<Entity["body"]>;
};
export type Frame={player?:{position:Vec3;forward:Vec3};bodies:{id:string;position:Vec3;rotation:[number,number,number,number]}[];
  progress:Record<string,{data:Record<string,unknown>;removed:boolean}>;projectiles:{id:number;position:Vec3}[];game?:Record<string,unknown>};
export type Bar={anchor:"entity"|"screen";label:string;value:string;maximum:string;offsetY?:number;visibleWhen?:string};
type PresetModule={
  id:string;version:string;behavior?:{bar?:Bar};player?:{behavior:string};plugin?:{role:"client"|"simulation";code:string};
};
export type PresetWorld={
  tick:number;revision:number;gravity:number;entities:Item[];ground:{size:number;material:Material};
  geometry?:Record<string,Extract<Shape,{type:"mesh"}>>;modules?:PresetModule[];
  physicsOrigin?:unknown;gameState?:unknown;progress?:unknown;play?:unknown;
};
type Simulation={
  physics:{tick:number;advance(ticks:number):void;game:{input(e:unknown):void;error?:string};
    behavior:{interact(id:string):void;error?:string};liveState():Frame;checkpoint():PresetSave};
  restore(state:PresetWorld):void;
  reconcile(world:PresetWorld,changed:Set<string>):void;
  rebuild(baseline:PresetWorld,live:PresetWorld):void;
  dispose():void;
};
export type Client={
  canvas:HTMLCanvasElement;hostInput?:boolean;checkpoint?:unknown;
  libraries:{physics:{create(world:PresetWorld,assets:Record<string,ArrayBuffer>):Promise<Simulation>}};
  camera:PerspectiveCamera;scene:Scene;input:(event:unknown)=>void;assets:Record<string,ArrayBuffer>;
  surface(mesh:Mesh,material:Material):void;world:PresetWorld;
  registerEntity:WorldClientApi["registerEntity"];
};

export type PresetSave={
  version?:number;revision?:number;authored?:Record<string,string>;
  entities:(Pick<Item,"id"|"position"|"rotation"> & {body:{type:"static"}|{type:"dynamic";velocity:Vec3;angularVelocity?:Vec3}})[];
  progress?:unknown;gameState?:unknown;play?:unknown;
};
