import type { CalibratedCamera } from "../calibrated-camera.ts";
import {FrameStream} from "./frame-stream.ts";
import {isPixelChannel, liveChannelLayout, type Channel, type ChannelPixels, type StructurePayloads} from "../capture-channels.ts";
import type {EntityRegistrySnapshot} from "../proxy-channels.ts";
import type {GameMode} from "./game-cursor.ts";
import type {GameControl,GameDraw,GameFiles,GameMount} from "./game-messages.ts";
import type {RestoreContext} from "../world/client-sdk.d.ts";
import { LIVE_FORMAT,type LiveFrameHeader } from "../live-gbuffer.ts";
import {sampleSlot} from "../renderer/render-profile.ts";
import {TICK_RATE,type WorldState} from "../world/state.ts";
import type {Json} from "../world/module-sdk.d.ts";
import type {Dimensions} from "../gbuffer.ts";
interface Clock {readonly tick:number;readonly targetTick:number;readonly roundId:string}
import type {Viewpoint} from "./protocol.ts";

type Snapshot=LiveFrameHeader["state"];
type Camera=LiveFrameHeader["camera"];
type Rendered = Pick<LiveFrameHeader,"referenceFrame"|"referenceTick"> & {
  tick:number;state:Snapshot;checkpoint?:WorldState["checkpoint"];camera:Camera;projection:LiveFrameHeader["projection"];
  pixels?:Uint8Array<ArrayBuffer>;image?:string;rgb?:string;whiteModel?:string;channels?:ChannelPixels;semanticGroups?:string[];semanticClasses?:Record<string,string>;
  registry?:EntityRegistrySnapshot;structure?:StructurePayloads;
};
let runtime:Promise<string>|undefined;
async function read(url:string,signal?:AbortSignal) {
  const response=await fetch(url,{signal});
  if(!response.ok) throw Error("Could not load "+url);
  return response;
}
export function clientPlugin(world:WorldState) {return world.modules?.find(m=>m.plugin?.role==="client");}

function assetVersions(world:WorldState) {
  const versions=new Map<string,string>();
  for(const {assetId,assetVersion} of world.entities) if(assetId){
    const key=assetId+(assetVersion?"@"+assetVersion:"");
    versions.set(key,key);
  }
  for(const [id,digest] of Object.entries(world.resources??{})) versions.set(id,id+"@"+digest);
  return versions;
}

async function readAssets(world:WorldState,signal?:AbortSignal,previous?:WorldState) {
  const prior=previous && assetVersions(previous);
  const versions=assetVersions(world);
  const base=import.meta.env.BASE_URL+"api/worlds/"+world.worldId+"/assets/";
  const assets=Object.fromEntries(await Promise.all([...versions].filter(([id,version])=>
    version!==prior?.get(id) || !version.includes("@"),
  ).map(async ([id,version])=>[id,await (await read(base+version,signal)).arrayBuffer()] as const)));
  return {assetKeys:[...versions.keys()],assets};
}

export async function loadGameFiles(world:WorldState,signal?:AbortSignal):Promise<GameFiles> {
  const code=clientPlugin(world)?.plugin?.code;
  if(!world.release || !code)throw Error("World has no published entry");
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(code)));
  if(Array.from(digest,n=>n.toString(16).padStart(2,"0")).join("")!==world.release.entry)throw Error("World entry hash mismatch");
  const base=import.meta.env.BASE_URL+"api/worlds/"+world.worldId+"/assets/";
  const [libraries,{assets}]=await Promise.all([
    Promise.all(Object.entries(world.release.libraries).map(async ([id,version])=>
      [id,await (await read(base+"library@"+version,signal)).arrayBuffer()] as const)),
    readAssets(world,signal),
  ]);
  return {code,libraries:Object.fromEntries(libraries),assets};
}

/** The parent owns time and publication. The plugin gets a private port and isolated document. */
export class GameView {
  readonly frame=document.createElement("iframe");
  private readonly port:MessagePort;
  private sequence=0;
  private readonly pending=new Map<number,{tick:number;commit:boolean;resolve:(r:Rendered)=>void;reject:(e:Error)=>void;submitted?:()=>void}>();
  private readonly samples: {image?:string;frame:LiveFrameHeader;published:boolean}[]=[];
  private readonly controls=new Map<number,{resolve:(value:unknown)=>void;reject:(e:Error)=>void;tick?:number}>();

  private ready:Promise<void>;
  private cancelMount:()=>void=()=>{};
  private busy=false;
  private reading=false;
  private publishQueue=Promise.resolve();
  private motionWork?:Promise<unknown>;
  private publishedMotion?:{stream:string;frame:number};
  private offlineFrame=0;
  private offlineReference:number|null=null;
  private stopped=false;
  private readonly stream:FrameStream;
  private lastSlot=-1;
  camera?:Camera;
  lastTick?:number;
  lastState?:Snapshot;
  firstFrame?:string;
  health?:{width:number;height:number;viewportDrawCalls:number;status:string;frameAgeMs:number};
  canRestore=false;
  canPrepareRevision=false;
  usesHostInput=false;
  constructor(parent:Element,world:WorldState,stream:FrameStream,hostInput:boolean,onInput:(value:Json)=>void,
    onSelect:(id?:string)=>void,files?:GameFiles) {
    this.stream=stream;
    const channel=new MessageChannel();this.port=channel.port1;
    this.frame.className="world-game-frame";
    this.frame.title="游戏世界";
    this.frame.setAttribute("sandbox","allow-scripts allow-pointer-lock");
    const ready=Promise.withResolvers<void>();
    const mount=new AbortController();
    this.cancelMount=()=>{
      const error=Error("World view closed");
      mount.abort(error);ready.reject(error);
    };
    void ready.promise.catch(()=>{});
    this.port.onmessage=({data})=>{
      if(data.type==="ready"){
        this.canRestore=data.restore===true;
        this.canPrepareRevision=data.prepareRevision===true;
        this.usesHostInput=hostInput && data.deviceInput===true;
        return ready.resolve();
      }
      if(data.type==="error") return ready.reject(Error(String(data.error)));
      if(data.type==="select") {onSelect?.(typeof data.entity==="string"?data.entity:undefined);return;}
      if(data.type==="input") {
        try { onInput(data.value); } catch { /* A malformed device event is discarded. */ }
        return;
      }
      const control=this.controls.get(data.id);
      if(control){
        this.controls.delete(data.id);
        if(data.error || (control.tick!==undefined && data.tick!==control.tick))
          control.reject(Error(data.error ?? "World acknowledgement mismatch"));
        else control.resolve(data.value);
        return;
      }
      const pending=this.pending.get(data.id);
      if(!pending)return;
      if(data.error || data.tick!==pending.tick) {
        this.pending.delete(data.id);
        pending.reject(Error(data.error ?? "Frame no longer belongs to this tick and round"));
        return;
      }
      const state=data.state as Snapshot;
      const submitted=data.type==="submitted";
      // A commit's observation becomes visible with its final acknowledgement and new revision.
      if(!data.inspection && (submitted!==pending.commit)){
        this.lastTick=data.tick;this.lastState=state;this.camera=data.camera;this.health=data.health;
        if(data.firstFrame)this.firstFrame=data.firstFrame;
      }
      if(submitted){
        pending.submitted?.();
        return;
      }
      this.pending.delete(data.id);
      pending.resolve({...data,state});
    };
    this.ready=(async()=>{
      runtime??=read(import.meta.env.BASE_URL+"world-game-runtime.js").then(r=>r.text()).catch(e=>{runtime=undefined;throw e;});
      const [src,loaded]=await Promise.all([runtime,files??loadGameFiles(world,mount.signal)]);
      mount.signal.throwIfAborted();
      const data:GameMount={...loaded,world,hostInput};
      this.frame.onload=()=>{
        this.frame.contentWindow?.postMessage(data,"*",[channel.port2]);
        this.frame.onload=null;
      };
      this.frame.srcdoc='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\'; style-src \'unsafe-inline\'; img-src data: blob:; connect-src blob: data:; font-src data: blob:; media-src blob: data:; form-action \'none\'; base-uri \'none\'"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#14191c}body{display:grid;place-items:center}canvas{display:block}</style><canvas tabindex="0"></canvas><script>'+src.replace(/<\/script/gi,"<\\/script")+'<\/script>';
      parent.append(this.frame);
      const timer=setTimeout(()=>ready.reject(Error("Game iframe did not finish mounting")),30000);
      try {await ready.promise;} finally {clearTimeout(timer);}
    })();
    // Mount can fail before the first repaint subscribes to the promise.
    void this.ready.catch(()=>{});
  }
  async control(command:GameControl,signal?:AbortSignal) {
    if(this.stopped)throw Error("World session closed");
    signal?.throwIfAborted();
    const id=++this.sequence, job=Promise.withResolvers<unknown>();
    this.controls.set(id,{...job,tick:"tick" in command?command.tick:undefined});
    const abort=()=>job.reject(signal?.reason);
    signal?.addEventListener("abort",abort,{once:true});
    const timer=setTimeout(()=>job.reject(Error("World did not acknowledge "+command.type)),15000);
    try{
      this.port.postMessage({...command,id});
      return await job.promise;
    }finally{
      clearTimeout(timer);this.controls.delete(id);
      signal?.removeEventListener("abort",abort);
    }
  }
  async prepareRevision(previous:WorldState,world:WorldState,signal:AbortSignal) {
    const resources=await readAssets(world,signal,previous);
    try{return await this.control({type:"prepare-revision",world,...resources},signal)===true;}
    catch(error){this.discardRevision(world.revision);throw error;}
  }
  discardRevision(revision:number){if(!this.stopped)this.port.postMessage({type:"discard-revision",revision});}
  commitRevision(revision:number,tick:number){return this.requestFrame({type:"commit-revision",revision,tick});}
  prewarm(tick:number){return this.requestFrame({type:"prewarm",tick});}
  restore(checkpoint:WorldState["checkpoint"],context:RestoreContext){
    return this.requestFrame({type:"restore",tick:context.tick,checkpoint,context});
  }
  cached(key?:{streamId:string;frame:number}) {
    if(!key)return this.samples.at(-1);
    const frame=this.samples.find(s=>s.frame.streamId===key.streamId && s.frame.frame===key.frame);
    if(!frame)throw Error("Player frame expired or unknown");
    return frame;
  }
  setMode(mode:GameMode) {this.port.postMessage({type:"mode",mode});}
  mounted() {return this.ready;}
  render(tick:number,capture?:Dimensions,image=false,viewpoint?:Viewpoint,submitted?:()=>void) {
    return this.requestFrame({tick,capture,image,viewpoint},submitted);
  }
  async captureOffline(tick:number,capture:Dimensions,captureImages:boolean,channels?:Channel[],calibration?:CalibratedCamera) {
    if (calibration) return this.requestFrame({tick, capture, channels, calibration, offline:true});
    const frame=this.offlineFrame;
    const motion=channels?.includes("motion")?{stream:"offline",frame,reference:this.offlineReference}:undefined;
    const result=await this.requestFrame({tick,capture,captureImages,channels,motion,offline:true});
    this.offlineReference=motion?frame:null;this.offlineFrame++;
    return result;
  }
  private async requestFrame(request:GameDraw,submitted?:()=>void):Promise<Rendered> {
    if(this.stopped)throw Error("World view closed");
    const id=++this.sequence;
    const job=Promise.withResolvers<Rendered>();
    this.pending.set(id,{...job,tick:request.tick,commit:request.type==="commit-revision",submitted});
    this.port.postMessage({...request,id,aspect:this.stream.capture.width/this.stream.capture.height});
    const timer=setTimeout(()=>job.reject(Error("Game iframe did not finish drawing")),15000);
    try { return await job.promise; } finally {clearTimeout(timer);this.pending.delete(id);}
  }
  streamChanged(){this.lastSlot=-1;this.publishedMotion=undefined;this.port.postMessage({type:"reset-motion"});}
  present(physics:Clock,baseline:WorldState,status:(text:string)=>void) {
    if(this.busy||this.stopped)return;
    this.busy=true;
    const tick=physics.targetTick;
    const streamId=this.stream.id;
    const slot=sampleSlot(tick,this.stream.capture.fps);
    const sample=!this.reading && this.stream.writable && slot>this.lastSlot;
    let submitted=false;
    const release=()=>{submitted=true;this.busy=false;};
    if(sample) {this.lastSlot=slot;this.reading=true;}
    const work=sample ? this.capture(physics,baseline,true,undefined,release).then(result=>{
      if(result.published) status("推流中 · Tick "+result.frame.tick);
    }) : this.render(tick,undefined,false,undefined,release);
    void work.catch(error=>{if(!this.stopped && streamId===this.stream.id)status(String(error));}).finally(()=>{
      if(!submitted)this.busy=false;
      if(sample)this.reading=false;
    });
  }
  /** Freeze identity and physics before crossing the MessagePort or awaiting GPU readback. */
  async capture(physics:Clock,baseline:WorldState,image:boolean,viewpoint?:Viewpoint,submitted?:()=>void) {
    if(!viewpoint && this.stream.channels.includes("motion")){
      const stream=this.stream.id,round=physics.roundId;
      while(this.motionWork)await this.motionWork.catch(()=>{});
      if(this.stream.id!==stream || physics.roundId!==round)throw Error("Stream changed while waiting for motion capture");
      const work=this.captureFrame(physics,baseline,image,viewpoint,submitted);
      this.motionWork=work;
      try{return await work;}finally{this.motionWork=undefined;}
    }
    return this.captureFrame(physics,baseline,image,viewpoint,submitted);
  }
  private async captureFrame(physics:Clock,baseline:WorldState,image:boolean,viewpoint?:Viewpoint,submitted?:()=>void) {
    const tick=physics.targetTick, roundId=physics.roundId;
    const streamId=this.stream.id;
    const names=this.stream.channels;
    const motion=!viewpoint && names.includes("motion")?{stream:streamId,frame:this.stream.nextIndex(),
      reference:this.publishedMotion?.stream===streamId?this.publishedMotion.frame:null}:undefined;
    const rendered=this.requestFrame({tick,capture:this.stream.capture,image,viewpoint,channels:names,motion},submitted);
    // GPU fences can resolve out of order. Publish completed samples in submission order.
    const ordered=this.publishQueue.then(()=>rendered);
    this.publishQueue=ordered.then(()=>{},()=>{});
    void rendered.catch(()=>{});
    const result=await ordered;
    if(this.stopped || roundId!==physics.roundId || streamId!==this.stream.id)
      throw Error("World or stream changed during capture");
    const channels=liveChannelLayout(names,this.stream.capture,result.structure);
    const last=channels.at(-1)!;
    const payload=new Uint8Array(last.offset+last.byteLength);
    for(const {name,offset,byteLength} of channels){
      const data=isPixelChannel(name) ? result.channels?.[name] : result.structure?.[name]?.bytes;
      if(data?.byteLength!==byteLength)throw Error("Incomplete channel "+name);
      payload.set(data,offset);
    }
    const frame:LiveFrameHeader={width:this.stream.capture.width,height:this.stream.capture.height,format:LIVE_FORMAT,worldId:baseline.worldId,worldRevision:baseline.revision,
      baselineRevision:baseline.revision,roundId,streamId,frame:motion?.frame??this.stream.nextIndex(),tick,tickRate:TICK_RATE,
      channels,registryRevision:result.registry?.revision ?? 0,
      camera:result.camera,projection:result.projection,state:result.state};
    if(names.includes("motion"))Object.assign(frame,{referenceFrame:result.referenceFrame,referenceTick:result.referenceTick});
    const published=!viewpoint && this.stream.publish(frame,payload,baseline,result.registry);
    if(motion && published)this.publishedMotion={stream:streamId,frame:motion.frame};
    const sample={image:result.image,frame,published};
    if(image && !viewpoint){
      this.samples.push(sample);
      if(this.samples.length>8)this.samples.shift();
    }
    return sample;
  }
  dispose() {
    if(this.stopped)return;
    this.stopped=true;this.port.postMessage({type:"dispose"});this.cancelMount();this.port.close();this.frame.remove();
    for(const job of this.pending.values())job.reject(Error("World view closed"));
    this.pending.clear();
    for(const job of this.controls.values())job.reject(Error("World view closed"));
    this.controls.clear();this.samples.length=0;
  }
}
