import type { CalibratedCamera } from "../calibrated-camera.ts";
import { dimensionsSchema, type Dimensions } from "../gbuffer.ts";
import { worldSchema, type WorldState } from "../world/state.ts";
import { WorldSession } from "./world-session.ts";
import type { LiveFrameHeader } from "../live-gbuffer.ts";
import type {Channel} from "../capture-channels.ts";

interface CapturePage {
  initialize(world:WorldState,size:Dimensions):Promise<WorldState>;
  named(ticks:number,channels:Channel[],calibration?:CalibratedCamera):Promise<Pick<LiveFrameHeader,"tick"|"camera"|"projection"|"roundId"|"state"|"referenceFrame"|"referenceTick"> & {channels:Partial<Record<Channel,string>>;semanticGroups?:string[];semanticClasses?:Record<string,string>}>;
  next(ticks:number,images?:boolean):Promise<Pick<LiveFrameHeader,"tick"|"camera"|"projection"|"roundId"|"state"> & {bytes:string;rgb?:string;whiteModel?:string}>;
  advance(ticks:number):Promise<WorldState>;
  snapshot():Promise<WorldState>;
}
declare global {interface Window { worldCapture?:CapturePage }}

function base64(bytes:Uint8Array) {
  const chunks:string[]=[];
  for(let start=0;start<bytes.length;start+=16384)
    chunks.push(String.fromCharCode(...bytes.subarray(start,start+16384)));
  return btoa(chunks.join(""));
}

/** Offline callers advance exactly the same simulation and submit the same geometry pass as live clients. */
export function installCapture(canvas:HTMLCanvasElement) {
  let session:WorldSession|undefined,size:Dimensions;
  window.worldCapture={
    async initialize(input,dimensions) {
      if(session)throw Error("Capture already initialized");
      size=dimensionsSchema.parse(dimensions);
      session=await WorldSession.load(canvas.parentElement!,worldSchema.parse(input));
      session.show();
      return session.snapshot();
    },
    async next(ticks,images=false) {
      if(!session)throw Error("Capture not initialized");
      await session.advance(ticks);
      const roundId=session.roundId;
      const {pixels,camera,projection,state,tick,rgb,whiteModel}=await session.captureOffline(size,images);
      if(!pixels)throw Error("Missing geometry data");
      if(images && (!rgb || !whiteModel))throw Error("Missing paired capture images");
      return {roundId,tick,bytes:base64(pixels),camera,projection,state,rgb,whiteModel};
    },
    async named(ticks,names,calibration){
      if (calibration && (ticks !== 0 || names.includes("motion"))) throw Error("Calibrated inspection requires a fixed tick and spatial channels");
      if(!session)throw Error("Capture not initialized");
      if (!calibration) await session.advance(ticks);
      const {tick,camera,projection,state,channels,semanticGroups,semanticClasses,referenceFrame,referenceTick}=await session.captureOffline(size,false,names,calibration);
      if(!channels)throw Error("Missing named capture");
      return {tick,camera,projection,state,roundId:session.roundId,semanticGroups,semanticClasses,referenceFrame,referenceTick,
        channels:Object.fromEntries(names.map(name=>[name,base64(channels[name]!)]))};
    },
    async advance(ticks){if(!session)throw Error("Capture not initialized");await session.advance(ticks);await session.draw();return session.snapshot();},
    snapshot(){if(!session)throw Error("Capture not initialized");return session.snapshot();}
  };
}

