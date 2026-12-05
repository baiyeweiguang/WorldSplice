import type { CalibratedCamera } from "../calibrated-camera.ts";
import type {Dimensions} from "../gbuffer.ts";
import type {RestoreContext} from "../world/client-sdk.d.ts";
import type {WorldState} from "../world/state.ts";
import type {GameMode} from "./game-cursor.ts";
import type {Viewpoint} from "./protocol.ts";
import type {LiveChannel} from "../capture-channels.ts";

export type QueuedInput = NonNullable<WorldState["pendingInputs"]>[number];
export type GameFiles = {
  code:string;
  libraries:Record<string,ArrayBuffer>;
  assets:Record<string,ArrayBuffer>;
};
export type GameMount = GameFiles & {world:WorldState;hostInput:boolean};
export type GameDraw = {
  motion?:{stream:string;frame:number;reference:number|null};
  tick:number;
  aspect?:number;
  capture?:Dimensions;
  captureImages?:boolean;
  offline?:boolean;
  channels?:readonly LiveChannel[];
  image?:boolean;
  viewpoint?:Viewpoint;
  calibration?:CalibratedCamera;
} & (
  | {type?:"draw"|"prewarm"}
  | {type:"commit-revision";revision:number}
  | {type:"restore";checkpoint:WorldState["checkpoint"];context:RestoreContext}
);
export type GameControl =
  | {type:"advance";tick:number;inputs:QueuedInput[]}
  | {type:"save";tick:number;checkpointOnly?:boolean}
  | {type:"inspect-entities";tick:number;entityId?:string}
  | {type:"prepare-revision";world:WorldState;assetKeys:string[];assets:GameFiles["assets"]};
export type GameMessage = ((GameDraw|GameControl) & {id:number})
  | {type:"discard-revision";revision:number}
  | {type:"mode";mode:GameMode}
  | {type:"reset-motion"}
  | {type:"dispose"};
