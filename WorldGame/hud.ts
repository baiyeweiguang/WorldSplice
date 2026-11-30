import {Raycaster,Vector3,type Group} from "three";
import type {Bar,Client,Frame,PresetWorld} from "./view-types";

export function createHud(api:Client,entities:Map<string,Group>) {
  const layer=document.createElement("div");layer.id="hud";document.body.append(layer);
  const style=document.createElement("style");
  style.textContent="#hud{position:absolute;inset:0;pointer-events:none;color:white;font:600 13px system-ui} .meter{position:absolute;padding:4px 7px;background:#192526dd;border-radius:4px;display:grid;gap:2px;min-width:58px}.screen{right:16px;bottom:16px;width:128px}.entity{transform:translate(-50%,-100%)}progress{width:100%;height:8px;accent-color:#6ed298} .aim{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)} .hint{position:absolute;top:8px;left:50%;transform:translateX(-50%);background:#172328b8;padding:4px 8px;white-space:nowrap}";
  document.head.append(style);
  const aim=document.createElement("span");aim.className="aim";aim.textContent="+";layer.append(aim);
  const hint=document.createElement("span");hint.className="hint";layer.append(hint);
  hint.textContent="点击锁定鼠标 · ~ 释放鼠标 · WASD 移动 · 左键射击";
  hint.hidden=!!api.hostInput;
  if(!api.hostInput)document.addEventListener("pointerlockchange",()=>{hint.hidden=!!document.pointerLockElement;});
  const rows:{id:string;bar:Bar;row:HTMLDivElement;label:HTMLElement;meter:HTMLProgressElement}[]=[];
  function setWorld(world:PresetWorld) {
    for(const {row} of rows)row.remove();
    rows.length=0;
    const mods=world.modules??[];
    const defs=new Map(mods.filter(m=>m.behavior?.bar).map(m=>[m.id,m.behavior!.bar!]));
    const actors=[...world.entities.map(e=>({id:e.id,behavior:e.behavior})),{id:"player",behavior:mods.find(m=>m.player)?.player?.behavior}];
    for(const actor of actors) {
      const bar=defs.get(actor.behavior??"");if(!bar)continue;
      const row=document.createElement("div");row.className="meter "+bar.anchor;row.dataset.actor=actor.id;
      const label=document.createElement("span"),meter=document.createElement("progress");
      row.append(label,meter);layer.append(row);rows.push({id:actor.id,bar,row,label,meter});
    }
  }
  setWorld(api.world);
  function update(frame:Frame) {
    for(const {id,bar,row,label,meter} of rows) {
      const saved=frame.progress[id], data=saved?.data;
      const value=data?.[bar.value], maximum=data?.[bar.maximum];
      row.style.display="none";
      if(saved?.removed||typeof value!=="number"||typeof maximum!=="number"||maximum<=0||bar.visibleWhen&&!data?.[bar.visibleWhen])continue;
      if(bar.anchor==="entity") {
        const node=entities.get(id);if(!node)continue;
        const position=node.getWorldPosition(new Vector3()),eye=api.camera.position,dir=position.clone().sub(eye);
        const ray=new Raycaster(eye,dir.clone().normalize(),0,dir.length());
        const hit=ray.intersectObjects(api.scene.children,true).find(h=>{
          for(let p=h.object;p;p=p.parent!) if(!p.visible || p.userData.viewOnly) return false;
          return true;
        });
        if(hit && !node.getObjectById(hit.object.id))continue;
        position.y+=bar.offsetY??1;
        const point=position.project(api.camera);
        if(Math.abs(point.x)>1||Math.abs(point.y)>1||Math.abs(point.z)>1)continue;
        const rect=api.canvas.getBoundingClientRect();
        row.style.left=(rect.x+(point.x+1)*rect.width/2)+"px";
        row.style.top=(rect.y+(1-point.y)*rect.height/2)+"px";
      }
      row.style.display="grid";meter.max=maximum;meter.value=value;label.textContent=bar.label+" "+value+" / "+maximum;
    }
  }
  function overlay(ctx:CanvasRenderingContext2D,w:number,h:number) {
    const viewport=api.canvas.getBoundingClientRect();
    ctx.scale(w/viewport.width,h/viewport.height);
    ctx.translate(-viewport.x,-viewport.y);ctx.font="600 13px system-ui";ctx.textBaseline="middle";
    for(const {row,meter,label} of rows) {
      if(row.style.display==="none")continue;
      const rect=row.getBoundingClientRect(), bar=meter.getBoundingClientRect();
      ctx.fillStyle="#192526";ctx.fillRect(rect.x,rect.y,rect.width,rect.height);ctx.fillStyle="white";
      ctx.fillText(label.textContent??"",rect.x+7,rect.y+12);
      ctx.fillStyle="#465450";ctx.fillRect(bar.x,bar.y,bar.width,bar.height);ctx.fillStyle="#6ed298";
      ctx.fillRect(bar.x,bar.y,bar.width*meter.position,bar.height);
    }
  }
  return {update,overlay,setWorld};
}
