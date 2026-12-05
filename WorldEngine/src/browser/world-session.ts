import type { CalibratedCamera } from "../calibrated-camera.ts";
import {previewCapture,type CaptureConfig} from "../renderer/render-profile.ts";
import type { Dimensions } from "../gbuffer.ts";
import { verifyGeometry, type WorldState } from "../world/state.ts";
import type {LiveFrameHeader} from "../live-gbuffer.ts";
import { FixedClock } from "../world/clock.ts";
import type {Json} from "../world/module-sdk.d.ts";
import type {RoundState} from "../world/game-contract.ts";
import {FrameStream} from "./frame-stream.ts";
import type {GameFiles,QueuedInput} from "./game-messages.ts";
import {GameView,clientPlugin,loadGameFiles} from "./game-view.ts";
import type {ActivationMode,RevisionActivation} from "./protocol.ts";
import type {Channel, LiveChannel} from "../capture-channels.ts";

type Saved = {data:WorldState["checkpoint"];state:LiveFrameHeader["state"]};
type StagedRevision =
  | {kind:"in-place";world:WorldState;view:GameView}
  | {kind:"replacement";world:WorldState;view:GameView;legacyFiles?:GameFiles};

function sameClient(previous:WorldState,next:WorldState) {
  const current=previous.release,target=next.release;
  if(!current || !target || current.sdk!==target.sdk || current.entry!==target.entry ||
    clientPlugin(previous)?.plugin?.code!==clientPlugin(next)?.plugin?.code)return false;
  const libraries=Object.entries(current.libraries);
  return libraries.length===Object.keys(target.libraries).length && libraries.every(([id,digest])=>target.libraries[id]===digest);
}

export class WorldSession {
  world:WorldState;
  view:GameView;
  readonly roundId=crypto.randomUUID();
  tick:number;
  targetTick:number;
  private readonly parent:Element;
  private readonly hostInput:boolean;
  private readonly clock=new FixedClock();
  private readonly stream:FrameStream;
  private realtimeDebt=0;
  private inputs:QueuedInput[]=[];
  private acknowledged:Promise<void>=Promise.resolve();
  private staged?:StagedRevision;
  private preparing?:{revision:number;abort:AbortController;work:Promise<void>};
  private applying?:{revision:number;work:Promise<RevisionActivation>};
  activation:ActivationMode="current";
  private disposed=false;
  onSelect?:(id?:string)=>void;

  private constructor(parent:Element,world:WorldState,hostInput:boolean,capture:CaptureConfig){
    this.stream=new FrameStream(capture);
    this.parent=parent;this.hostInput=hostInput;this.world=world;this.tick=this.targetTick=world.tick;
    this.inputs=structuredClone(world.pendingInputs ?? []);
    this.view=this.createView(world);
  }
  private createView(world:WorldState,files?:GameFiles){
    const view=new GameView(this.parent,world,this.stream,this.hostInput,event=>{if(this.view===view)this.input(event);},
      id=>{if(this.view===view)this.onSelect?.(id);},files);
    view.frame.style.visibility="hidden";
    return view;
  }
  static async load(parent:Element,world:WorldState,hostInput=false,capture=previewCapture){
    await verifyGeometry(world);
    const session=new WorldSession(parent,world,hostInput,capture);
    try{await session.view.mounted();await session.draw();return session;}
    catch(error){session.dispose();throw error;}
  }
  get round():RoundState {
    const round=this.view.lastState?.round;
    if(round && typeof round==="object" && !Array.isArray(round) &&
       (round.phase==="playing" || round.phase==="won" || round.phase==="lost")){
      const result=round.result;
      return {phase:round.phase,result:result==="victory" || result==="defeat"?result:null};
    }
    return {phase:"playing",result:null};
  }
  liveState(){return this.view.lastState ?? {};}
  input(value:Json,device?:true){
    const tick=this.targetTick+1;
    // Mouse polling can outpace the fixed clock. Coalesce adjacent moves without crossing an input edge.
    const last=this.inputs.at(-1);
    if(device && last?.device && last.tick===tick && value && typeof value==="object" && !Array.isArray(value) &&
      value.type==="look" && last.value && typeof last.value==="object" && !Array.isArray(last.value) && last.value.type==="look"){
      last.value.dx=Number(last.value.dx)+Number(value.dx);
      last.value.dy=Number(last.value.dy)+Number(value.dy);
      return;
    }
    if(this.inputs.length<256)this.inputs.push({tick,value:structuredClone(value),device});
  }
  interact(id:string){this.input({type:"interact",id});}
  settled(){return this.acknowledged;}
  async settledRevision(){await this.applying?.work.catch(()=>{});}
  resetClock(now=performance.now()){this.clock.reset(now);this.realtimeDebt=0;}
  advanceTo(now:number){
    this.realtimeDebt=Math.min(12,this.realtimeDebt+this.clock.elapsed(now));
    if(this.tick!==this.targetTick)return this.acknowledged;
    const ticks=this.realtimeDebt;
    this.realtimeDebt=0;
    return this.advance(ticks);
  }
  advance(ticks:number){
    if(!Number.isSafeInteger(ticks)||ticks<0||!Number.isSafeInteger(this.targetTick+ticks))throw Error("Invalid tick count");
    if(!ticks || this.applying)return this.acknowledged;
    const target=this.targetTick+=ticks;
    this.acknowledged=this.view.control({type:"advance",tick:target,inputs:this.inputs.splice(0)}).then(()=>{this.tick=target;});
    return this.acknowledged;
  }
  async draw(size?:Dimensions,image=false){
    if(this.applying)await this.settledRevision();
    return this.view.render(this.targetTick,size,image);
  }
  async captureOffline(size:Dimensions,images:boolean,channels?:Channel[],calibration?:CalibratedCamera){
    if(this.applying)await this.settledRevision();
    return this.view.captureOffline(this.targetTick,size,images,channels,calibration);
  }
  present(status:(text:string)=>void){if(!this.applying)this.view.present(this,this.world,status);}
  broadcast(url?:string){if(this.stream.connect(url))this.view.streamChanged();}
  selectChannels(names:readonly LiveChannel[]){
    this.stream.channels=names;
    this.stream.rotate();
    this.view.streamChanged();
  }
  async snapshot():Promise<WorldState>{
    if(this.applying)await this.settledRevision();
    const world=this.world;
    const tick=this.targetTick;
    const pendingInputs=structuredClone(this.inputs);
    const {data:checkpoint,state:observation}=await this.view.control({type:"save",tick}) as Saved;
    const poses=new Map(observation?.bodies?.map(p=>[p.id,p]));
    const entities=world.entities.map(e=>{
      const pose=poses.get(e.id);
      if(!pose || e.body.type!=="dynamic")return e;
      return {...e,position:pose.position,rotation:pose.rotation,body:{...e.body,
        velocity:pose.velocity ?? e.body.velocity,angularVelocity:pose.angularVelocity ?? e.body.angularVelocity}};
    });
    return {...world,tick,entities,checkpoint,pendingInputs};
  }
  show(){this.view.frame.style.visibility="";}
  prepare(world:WorldState):Promise<void>{
    if(this.disposed)return Promise.reject(Error("World session closed"));
    if(world.revision<=this.world.revision)return Promise.resolve();
    if(this.applying)return this.settledRevision().then(()=>this.prepare(world));
    if(this.staged?.world.revision===world.revision)return Promise.resolve();
    if(this.preparing?.revision===world.revision)return this.preparing.work;
    if((this.preparing?.revision??this.staged?.world.revision??0)>world.revision)
      return Promise.reject(Error("Revision superseded"));
    this.discard();
    const abort=new AbortController(),{signal}=abort;
    const work=(async()=>{
      await verifyGeometry(world);
      signal.throwIfAborted();
      const active=this.view;
      if(active.canPrepareRevision && sameClient(this.world,world)){
        const accepted=await active.prepareRevision(this.world,world,signal).catch(()=>{
          signal.throwIfAborted();
          return false;
        });
        signal.throwIfAborted();
        if(accepted){this.staged={kind:"in-place",world,view:active};return;}
      }
      const files=await loadGameFiles(world,signal);
      signal.throwIfAborted();
      const view=this.createView(world,files);
      const cancel=()=>view.dispose();
      signal.addEventListener("abort",cancel,{once:true});
      try{
        await view.mounted();
        if(view.canRestore)await view.prewarm(world.tick);
        signal.throwIfAborted();
        this.staged={kind:"replacement",world,view,legacyFiles:view.canRestore?undefined:files};
      }catch(error){view.dispose();throw error;}
      finally{signal.removeEventListener("abort",cancel);}
    })().finally(()=>{if(this.preparing?.abort===abort)this.preparing=undefined;});
    this.preparing={revision:world.revision,abort,work};
    return work;
  }
  apply(revision:number):Promise<RevisionActivation>{
    if(this.applying?.revision===revision)return this.applying.work;
    if(revision<=this.world.revision)return Promise.resolve({activeRevision:this.world.revision,activation:this.activation});
    const staged=this.staged;
    if(staged?.world.revision!==revision || this.applying)throw Error("Revision was not prepared");
    const work=this.commit(staged).finally(()=>{this.applying=undefined;});
    this.applying={revision,work};
    return work;
  }
  private async commit(staged:StagedRevision):Promise<RevisionActivation>{
    const old=this.view;
    const tick=this.targetTick;
    try {
      let activation:ActivationMode="in-place";
      if(staged.kind==="in-place"){
        // The frame's port processes this after the final advance to the same tick.
        await Promise.all([this.acknowledged,old.commitRevision(staged.world.revision,tick)]);
      }else{
        const [,saved]=await Promise.all([
          this.acknowledged,old.control({type:"save",tick,checkpointOnly:old.canRestore}),
        ]);
        const checkpoint=(saved as Saved).data;
        if(this.staged!==staged)throw Error("Revision superseded");
        if(staged.legacyFiles){
          activation="legacy";
          staged.view.dispose();
          staged.view=this.createView({...staged.world,tick,checkpoint,pendingInputs:undefined},staged.legacyFiles);
          await staged.view.mounted();
          await staged.view.render(tick);
        }else{
          activation="replacement";
          await staged.view.restore(checkpoint,{
            tick,fromRevision:this.world.revision,toRevision:staged.world.revision,
          });
        }
      }
      if(this.staged!==staged)throw Error("Revision superseded");
      this.world=staged.world;
      this.view=staged.view;
      this.activation=activation;
      this.staged=undefined;
      this.stream.rotate();
      this.view.streamChanged();
      this.show();
      if(this.view!==old)old.dispose();
      return {activeRevision:this.world.revision,activation};
    } catch(error){
      if(this.staged===staged)this.discard();
      throw error;
    }
  }
  discard(){
    this.preparing?.abort.abort(Error("Revision superseded"));
    this.preparing=undefined;
    const staged=this.staged;
    this.staged=undefined;
    if(staged?.kind==="in-place")staged.view.discardRevision(staged.world.revision);
    else staged?.view.dispose();
  }
  dispose(){this.disposed=true;this.discard();this.broadcast();this.view.dispose();}
}
