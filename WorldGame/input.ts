// Change device bindings here. Simulation receives world-defined action names.
import type {DeviceInput} from "@worldsplice/client";

export const keys:Record<string,string>={KeyW:"forward",KeyS:"back",KeyA:"left",KeyD:"right",
  KeyR:"reload",Space:"jump",ShiftLeft:"sprint",KeyE:"interact"};
export const buttons:Record<number,string>={0:"primary"};
export function deviceInput(event:DeviceInput) {
  if(event.type==="look" || event.type==="clear")return event;
  if(event.type==="held")return {type:"held",actions:[...event.keys.map(code=>keys[code]),
    ...event.buttons.map(button=>buttons[button])].filter(Boolean)};
  const action=event.type==="key"?keys[event.code]:buttons[event.button];
  if(action)return {type:"action",action,phase:event.pressed?"pressed":"released"};
}

export function bindInput(canvas:HTMLCanvasElement,input:(event:unknown)=>void) {
  const send=(action:string|undefined,phase:string)=>{if(action)input({type:"action",action,phase});};
  canvas.onpointerdown=event=>{
    if(document.pointerLockElement!==canvas){void canvas.requestPointerLock()?.catch(()=>{});return;}
    send(buttons[event.button],"pressed");
  };
  window.onpointerup=e=>send(buttons[e.button],"released");
  document.onmousemove=e=>{if(document.pointerLockElement===canvas)input({type:"look",dx:e.movementX,dy:e.movementY});};
  window.onkeydown=e=>{if(!keys[e.code]||e.repeat)return;e.preventDefault();send(keys[e.code],"pressed");};
  window.onkeyup=e=>send(keys[e.code],"released");
  window.onblur=()=>input({type:"clear"});
  document.onpointerlockchange=()=>{if(!document.pointerLockElement)input({type:"clear"});};
  canvas.focus();
}
