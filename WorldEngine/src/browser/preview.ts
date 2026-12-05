import { TICK_RATE, worldSchema, type WorldState } from "../world/state.ts";
import { installHostGameInput } from "./game-input.ts";
import { WorldSession } from "./world-session.ts";
import type { GameView } from "./game-view.ts";
import {LIVE_CHANNELS,dlssInputs,proxyInputs,type LiveChannel} from "../capture-channels.ts";
import {alayaInputs,captureSchema,previewCapture} from "../renderer/render-profile.ts";
import {capturePreferences} from "../renderer/capture-preferences.ts";
import { WORLD_API, worldSocketUrl, type ChatObservation, type ResetApproval } from "./protocol.ts";

export interface Preview {
  observation(): ChatObservation|undefined;
  selectWorld(id?:string,pinnedRevision?:number):Promise<void>;
  refreshWorld(id:string):Promise<void>;
}

/** Editor controls and Agent RPCs drive the same world session as offline capture. */
export function startPreview(canvas:HTMLCanvasElement):Preview {
  const element=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T;
  const play=element<HTMLButtonElement>("play"), step=element<HTMLButtonElement>("step");
  const game=element<HTMLButtonElement>("enter-game"), edit=element<HTMLButtonElement>("edit-mode");
  const reset=element<HTMLButtonElement>("reset"), save=element<HTMLButtonElement>("save");
  const load=element<HTMLInputElement>("load"), follow=element<HTMLButtonElement>("view-agent-world");
  const broadcast=element<HTMLInputElement>("stream-enabled"), copy=element<HTMLButtonElement>("copy-stream");
  const viewStream=element<HTMLAnchorElement>("view-stream");
  const streamStatus=element<HTMLOutputElement>("stream-status"), clock=element<HTMLOutputElement>("clock");
  const dialog=element<HTMLDialogElement>("reset-approval");
  const parent=canvas.parentElement!;
  canvas.style.visibility="hidden";
  let pinned=false;
  let session:WorldSession|undefined, selected:string|undefined, selectedEntity:string|undefined;
  const profile=element<HTMLSelectElement>("channel-profile"), options=element<HTMLDivElement>("channel-options");
  const labels:Record<LiveChannel,string>={rgb:"RGB",albedo:"基色",depth:"深度",metallic:"金属度",normal:"法线",
    roughness:"粗糙度",whiteModel:"白模",semantic:"语义遮罩",motion:"运动矢量",bbox3d:"3D 框",skeleton3d:"骨架"};
  const boxes=LIVE_CHANNELS.map(name=>{
    const label=document.createElement("label"),box=document.createElement("input");
    box.type="checkbox";box.value=name;label.title=name;
    label.append(box,labels[name]);options.append(label);
    return box;
  });
  let pendingSave=Promise.resolve();
  let editSerial=0;
  const preferenceUrl=(id:string)=>import.meta.env.BASE_URL+WORLD_API+"/"+encodeURIComponent(id)+"/renderer/preferences";
  const saveStatus=element<HTMLOutputElement>("channel-save-status");
  let custom:LiveChannel[]=["rgb"];
  function selectedChannels():readonly LiveChannel[]{
    if(profile.value==="dlss5-input")return [...dlssInputs];
    if(profile.value==="alaya")return [...alayaInputs.required];
    if(profile.value==="proxy")return proxyInputs;
    if(profile.value==="all")return LIVE_CHANNELS;
    return custom;
  }
  function displayChannels(){
    const names=selectedChannels();
    boxes.forEach((box,i)=>{
      box.checked=names.includes(LIVE_CHANNELS[i]);
      box.disabled=names.length===1 && box.checked;
    });
    element("channel-count").textContent=names.length+" / "+LIVE_CHANNELS.length;
  }
  function saveSelection(){
    if(!following || !selected || !session)return;
    const id=selected,serial=++editSerial;
    const body=JSON.stringify({profile:profile.value,custom});
    saveStatus.value="正在保存…";
    pendingSave=pendingSave.then(async()=>{
      const response=await fetch(preferenceUrl(id),{method:"PUT",headers:{"Content-Type":"application/json"},body,keepalive:true});
      if(!response.ok)throw Error("采集设置保存失败");
      if(serial===editSerial)saveStatus.value="已保存";
    }).catch(()=>{if(serial===editSerial)saveStatus.value="保存失败，请重试";});
  }
  profile.onchange=()=>{
    displayChannels();session?.selectChannels(selectedChannels());saveSelection();
  };
  options.onchange=()=>{
    custom=LIVE_CHANNELS.filter((_,i)=>boxes[i].checked);
    profile.value="custom";displayChannels();session?.selectChannels(custom);saveSelection();
  };
  displayChannels();
  let playing=false, interactive=false, editing=false, following=true, publisher=false;
  let generation=0, contextId=crypto.randomUUID();
  let currentView:GameView|undefined;
  let activationFailure:{revision:number;error:string}|undefined;
  let socket:WebSocket|undefined, reconnect:ReturnType<typeof setTimeout>|undefined;
  let approval:{id:string;socket:WebSocket}|undefined;
  const devices=installHostGameInput(parent,input=>{if(session?.view.usesHostInput)session.input(input,true);});
  function error(value:unknown){element("error").textContent=value instanceof Error ? value.message : String(value);}
  function syncGameMode(){
    const view=session?.view;
    const mode=editing?"edit":interactive?"play":"explore";
    devices.setActive(mode==="play" && !!view?.usesHostInput);
    view?.setMode(mode);
    if(view!==currentView){
      currentView=view;contextId=crypto.randomUUID();
      if(view?.usesHostInput)devices.syncHeld();
    }
  }
  function controls(){
    for(const button of [play,game,edit,reset,save])button.disabled=!session;
    step.disabled=!session || playing;
    play.textContent=playing?"暂停物理":"播放物理";
    game.textContent=interactive?"退出游戏":"进入游戏";
    game.setAttribute("aria-pressed",String(interactive));
    edit.setAttribute("aria-pressed",String(editing));
    edit.textContent=editing?"返回探索":"选择实体";
    follow.hidden=following || !selected;
    copy.disabled=!following || !selected;
    if(session)element("world-info").textContent=session.world.worldId+" · Revision "+session.world.revision+" · "+session.world.entities.length+" 个实体";
  }
  function syncStream(){
    const url=publisher && following && selected && playing && broadcast.checked ?
      worldSocketUrl(import.meta.env.BASE_URL,selected,"gbuffer/publish"):undefined;
    session?.broadcast(url);
    streamStatus.value=url?"等待采样":"推流待机";
  }
  function setPlaying(next:boolean){
    playing=next;session?.resetClock();controls();syncStream();
  }
  function activate(next:WorldSession){
    session?.dispose();session=next;selectedEntity=undefined;
    next.selectChannels(selectedChannels());
    activationFailure=undefined;
    element("selection").textContent="";
    next.onSelect=id=>{selectedEntity=id;element("selection").textContent=id?"选中 "+id:"";};
    next.resetClock();next.show();syncGameMode();
    element("error").textContent="";
    controls();syncStream();
  }
  async function replace(state:WorldState,serial:number,valid=()=>true){
    let capture=previewCapture;
    if(following && selected){
      const profile=await fetch(import.meta.env.BASE_URL+WORLD_API+"/"+encodeURIComponent(selected)+"/renderer/capture");
      if(!profile.ok)throw Error("Could not load capture configuration");
      capture=captureSchema.parse(await profile.json());
    }
    const next=await WorldSession.load(parent,state,true,capture);
    if(serial!==generation || !valid()){next.dispose();throw Error("World changed while loading");}
    displayChannels();activate(next);
    return next;
  }
  async function readWorld(id:string,pinnedRevision?:number){
    const res=await fetch(import.meta.env.BASE_URL+WORLD_API+"/"+id+(pinnedRevision===undefined?"/state":"/releases/"+pinnedRevision));
    if(!res.ok)throw Error("无法读取世界快照");
    return worldSchema.parse(await res.json());
  }
  async function revision(active:WorldSession,next:WorldState,commit:boolean){
    if(next.worldId!==active.world.worldId || next.tick!==active.world.tick)throw Error("Runtime snapshot mismatch");
    try{
      await active.prepare(next);
      if(active!==session)throw Error("World changed");
      if(!commit)return;
      const result=await active.apply(next.revision);
      if(active!==session)throw Error("World changed");
      syncGameMode();controls();
      if(!activationFailure || activationFailure.revision<=result.activeRevision){
        activationFailure=undefined;
        element("error").textContent="";
      }
      return result;
    }catch(reason){
      if(active===session && next.revision>active.world.revision && next.revision>=(activationFailure?.revision??0))
        activationFailure={revision:next.revision,error:reason instanceof Error?reason.message:String(reason)};
      throw reason;
    }
  }
  async function refreshWorld(id:string){
    const active=session,serial=generation;
    if(pinned || !following || selected!==id || !active)return;
    try {
      const next=await readWorld(id);
      if(serial!==generation || active!==session)return;
      if(next.tick!==active.world.tick)await replace(next,serial);
      else await revision(active,next,true);
    } catch(reason){if(serial===generation)error(reason);}
  }
  function observation():ChatObservation|undefined {
    if(!session || !selected || !following || selected!==session.world.worldId)return;
    const {camera,lastState,lastTick}=session.view;
    if(!camera || !lastState || lastTick===undefined)return;
    const x=camera.target[0]-camera.position[0],y=camera.target[1]-camera.position[1],z=camera.target[2]-camera.position[2];
    const length=Math.hypot(x,y,z);
    return {worldId:selected,revision:session.world.revision,tick:lastTick,
      roundId:session.roundId,round:session.round,playing,camera:camera.position,
      forward:[x/length,y/length,z/length],player:lastState.player?.position,selectedId:selectedEntity};
  }
  function dismiss(){
    approval=undefined;if(dialog.open)dialog.close();
  }
  function answer(yes:boolean){
    if(approval?.socket.readyState===WebSocket.OPEN)approval.socket.send(JSON.stringify({id:approval.id,value:yes}));
    dismiss();
  }
  dialog.addEventListener("submit",e=>{e.preventDefault();answer(e.submitter?.getAttribute("value")==="approve");});
  dialog.addEventListener("cancel",e=>{e.preventDefault();answer(false);});
  function requestApproval(msg:ResetApproval,peer:WebSocket){
    if(approval)return false;
    approval={id:msg.id,socket:peer};
    element("reset-approval-scope").textContent=selected+" · 修订 "+msg.revision;
    element("reset-approval-reason").textContent=msg.reason;
    dialog.showModal();
  }
  async function restart(state:WorldState,resume:boolean,valid=()=>true){
    setPlaying(false);
    const next=await replace(state,++generation,valid);
    if(interactive)next.input({type:"join"});
    setPlaying(resume);
    return next;
  }
  function connect(id:string){
    const peer=new WebSocket(worldSocketUrl(import.meta.env.BASE_URL,id,"runtime"));socket=peer;
    peer.onmessage=async({data})=>{
      if(socket!==peer)return;
      if(data==="state"){void refreshWorld(id);return;}
      const msg=JSON.parse(data);
      const send=(value:unknown)=>{if(socket===peer && peer.readyState===WebSocket.OPEN)peer.send(JSON.stringify({id:msg.id,value}));};
      try {
        if(msg.type==="writer"){publisher=true;syncStream();return;}
        const active=session;
        if(!active || !following || selected!==id)throw Error("Runtime is offline");
        switch(msg.type){
          case "confirm-reset": if(requestApproval(msg,peer)===false)send(false);return;
          case "cancel-reset": if(approval?.id===msg.id)dismiss();return;
          case "reset":{
            const state=worldSchema.parse(msg.state);
            if(state.worldId!==id)throw Error("Wrong world");
            const next=await restart(state,false,()=>socket===peer && Date.now()<msg.deadline);
            await next.draw(undefined,true);
            send({...next.view.health,contextId,firstFrame:next.view.firstFrame,roundId:next.roundId,tick:next.tick,round:next.round,playing});return;
          }
          case "restart":{
            const next=await restart(active.world,playing);
            send({worldId:id,roundId:next.roundId,tick:next.tick,round:next.round,playing});return;
          }
          case "play": setPlaying(msg.playing===true);await active.settled();send({worldId:id,playing,tick:active.tick});return;
          case "screenshot": {
            await active.settledRevision();
            const cached=active.view.cached(msg.key);
            const latest=cached && (msg.key || (cached.frame.worldRevision===active.world.revision &&
              ((playing && cached.published) || cached.frame.tick===active.targetTick)));
            send(latest ? cached : await active.view.capture(active,active.world,true));return;
          }
          case "camera":
            await active.settledRevision();send(await active.view.capture(active,active.world,true,msg.camera));return;
          case "poses":{
            await active.settledRevision();
            const observation=active.liveState(), byId=new Map(active.world.entities.map(e=>[e.id,e]));
            send([...(observation.bodies ?? []).map(p=>({...byId.get(p.id),...p})),
              ...active.world.entities.filter(e=>!observation.bodies?.some(p=>p.id===e.id))]);return;
          }
          case "proxy": {
            await active.settledRevision();
            const view = active.view;
            const sample = await view.control({ type:"inspect-entities",tick:active.targetTick,entityId:msg.entityId });
            if (active !== session || view !== active.view) throw Error("World changed during entity inspection");
            send(sample);
            return;
          }
          case "observe": await active.settledRevision();send({...observation(),activation:active.activation,activationFailure,
            state:active.liveState(),game:active.liveState().game,
            rendering:{...active.view.health,contextId,visibility:document.visibilityState}});return;
          case "discard":active.discard();return;
          case "prepare": case "apply": send(await revision(active,worldSchema.parse(msg.state),msg.type==="apply")??true);return;
          default:throw Error("Unknown runtime request");
        }
      } catch(reason){if(peer.readyState===WebSocket.OPEN)peer.send(JSON.stringify({id:msg.id,error:String(reason)}));}
    };
    peer.onclose=()=>{
      if(approval?.socket===peer)dismiss();
      if(socket!==peer)return;
      publisher=false;syncStream();reconnect=setTimeout(()=>connect(id),1000);
    };
  }
  async function selectWorld(id?:string,pinnedRevision?:number){
    editSerial++;saveStatus.value="";
    pinned=pinnedRevision!==undefined;
    const serial=++generation;
    clearTimeout(reconnect);const old=socket;socket=undefined;old?.close();dismiss();
    publisher=false;playing=interactive=editing=false;following=true;selected=id;
    const viewer=new URL(import.meta.env.BASE_URL+"gbuffer.html",location.href);
    if(id)viewer.searchParams.set("world",id);
    viewStream.href=viewer.href;
    session?.dispose();session=undefined;syncGameMode();controls();element("world-info").textContent="正在加载世界…";
    if(!id){element("world-info").textContent="选择已发布的世界";return;}
    try {
      await pendingSave;
      const [state,response]=await Promise.all([readWorld(id,pinnedRevision),fetch(preferenceUrl(id))]);
      if(serial!==generation)return;
      if(!response.ok)throw Error("读取采集设置失败");
      const prefs=capturePreferences.parse(await response.json());
      if(serial!==generation)return;
      profile.value=prefs.profile;custom=prefs.custom;
      await replace(state,serial);if(serial===generation && pinnedRevision===undefined)connect(id);
    }
    catch(reason){if(serial===generation)error(reason);}
  }
  play.onclick=()=>setPlaying(!playing);
  step.onclick=()=>{try{void session?.advance(1).catch(error);}catch(reason){error(reason);}};
  game.onclick=()=>{
    interactive=!interactive;editing=false;syncGameMode();
    session?.input({type:interactive?"join":"leave"});setPlaying(interactive);
  };
  edit.onclick=()=>{editing=!editing;syncGameMode();controls();};
  document.addEventListener("keydown",e=>{
    if(editing && e.code==="KeyE" && selectedEntity)session?.interact(selectedEntity);
  });
  reset.onclick=()=>{if(session)void restart(session.world,false).catch(error);};
  load.onchange=async()=>{
    const file=load.files?.[0];load.value="";if(!file)return;
    try {const state=worldSchema.parse(JSON.parse(await file.text()));following=false;interactive=false;await restart(state,false);}
    catch(reason){error(reason);}
  };
  follow.onclick=()=>void selectWorld(selected);
  save.onclick=async()=>{
    const active=session;if(!active)return;
    try {
      const state=await active.snapshot();
      if(active!==session)throw Error("World changed");
      const url=URL.createObjectURL(new Blob([JSON.stringify(state,null,2)],{type:"application/json"}));
      const a=document.createElement("a");a.href=url;a.download=state.worldId+"-"+state.tick+".json";a.click();
      setTimeout(()=>URL.revokeObjectURL(url),0);
    }catch(reason){error(reason);}
  };
  broadcast.onchange=syncStream;
  copy.onclick=async()=>{if(selected)try{await navigator.clipboard.writeText(worldSocketUrl(import.meta.env.BASE_URL,selected,"gbuffer"));copy.textContent="已复制地址";}catch(reason){error(reason);}};
  function frame(now:number){
    if(session)try{
      if(playing)void session.advanceTo(now).catch(reason=>{setPlaying(false);error(reason);});
      clock.value="Tick "+session.tick+" · "+TICK_RATE+" Hz";
      session.present(text=>{streamStatus.value=text;});
    }catch(reason){setPlaying(false);error(reason);}
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);controls();
  return {selectWorld,refreshWorld,observation};
}
