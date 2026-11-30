import type {DeviceInput} from "../world/client-sdk.d.ts";
import {installGameCursor} from "./game-cursor.ts";

/** Capture native device events on a viewport element that outlives the game iframe. */
export function installHostGameInput(parent:Element,send:(input:DeviceInput)=>void) {
  const target=document.createElement("div");
  target.className="world-game-input";
  target.tabIndex=0;
  target.hidden=true;
  target.setAttribute("aria-label","点击游戏画面锁定鼠标，按 ~ 释放");
  parent.append(target);
  const cursor=installGameCursor(target);
  const keys=new Set<string>(),buttons=new Set<number>();
  const locked=()=>document.pointerLockElement===target;
  const focused=()=>!target.hidden && (locked() || document.activeElement===target);
  let wasLocked=false;
  function clear() {
    keys.clear();buttons.clear();
    send({type:"clear"});
  }
  target.onpointerdown=event=>{
    target.focus({preventScroll:true});
    if(!locked()){void target.requestPointerLock()?.catch(()=>{});return;}
    buttons.add(event.button);
    send({type:"button",button:event.button,pressed:true});
  };
  window.addEventListener("pointerup",event=>{
    if(buttons.delete(event.button))send({type:"button",button:event.button,pressed:false});
  });
  document.addEventListener("mousemove",event=>{
    if(locked() && (event.movementX || event.movementY))send({type:"look",dx:event.movementX,dy:event.movementY});
  });
  window.addEventListener("keydown",event=>{
    if(!focused() || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.isComposing)return;
    if(locked() || event.code!=="Tab")event.preventDefault();
    keys.add(event.code);
    send({type:"key",code:event.code,pressed:true});
  });
  window.addEventListener("keyup",event=>{
    if(keys.delete(event.code))send({type:"key",code:event.code,pressed:false});
  });
  window.addEventListener("blur",()=>{if(wasLocked || keys.size || buttons.size)clear();});
  document.addEventListener("pointerlockchange",()=>{
    const captured=locked();
    if(wasLocked && !captured)clear();
    wasLocked=captured;
  });
  return {
    setActive(active:boolean){
      if(target.hidden===!active)return;
      if(!active){
        clear();
        target.blur();
      }
      target.hidden=!active;
      cursor.setMode(active?"play":"explore");
    },
    syncHeld(){
      if(!target.hidden)send({type:"held",keys:[...keys],buttons:[...buttons]});
    },
  };
}
