import type { Vec3 } from "@worldsplice/sdk";

type Input = {type:string; action?:string; phase?:"pressed"|"released"; dx?:number; dy?:number; actions?:string[]};
type Pose = {position:Vec3;forward:Vec3};
type Controls = {active?:boolean; keys?:Record<string,boolean>; yaw?:number; pitch?:number; vertical?:number};
interface Tick {
  dt:number; tick:number; camera:{position:Vec3;target:Vec3}; gravity:number; data:Controls; inputs:Input[];
  player?:Pose; raycast(from:Vec3,to:Vec3,ignore?:string):{point:Vec3}|null;
}

export default {
  step(ctx:Tick) {
    const data=ctx.data, keys=data.keys ??= {};
    let yaw=data.yaw ?? Math.atan2(ctx.camera.target[0]-ctx.camera.position[0],ctx.camera.target[2]-ctx.camera.position[2]);
    let pitch=data.pitch ?? 0;
    const actions:{action:string;phase:string}[]=[];
    let jump=false;
    for(const input of ctx.inputs) {
      if(input.type==="join") data.active=true;
      if(input.type==="leave") data.active=false;
      if(input.type==="clear" || input.type==="leave") for(const key of Object.keys(keys)) delete keys[key];
      if(input.type==="held" && data.active) {
        for(const key of Object.keys(keys)) delete keys[key];
        for(const action of input.actions??[])keys[action]=true;
      }
      if(input.type==="look" && data.active) {
        yaw-=Number(input.dx||0)*0.0025;
        pitch=Math.max(-1.48,Math.min(1.48,pitch-Number(input.dy||0)*0.0025));
      }
      if(input.type==="action" && input.action && input.phase && data.active) {
        keys[input.action]=input.phase==="pressed";
        if(input.action==="jump" && keys.jump) jump=true;
        actions.push({action:input.action,phase:input.phase});
      }
    }
    if(!data.active) return {data,player:null,actions:[]};
    data.yaw=yaw;data.pitch=pitch;
    const pos:Vec3=ctx.player ? [...ctx.player.position] : [ctx.camera.position[0],ctx.camera.position[1]-0.63,ctx.camera.position[2]];
    const strafe=Number(!!keys.right)-Number(!!keys.left), step=Number(!!keys.forward)-Number(!!keys.back);
    const scale=(keys.sprint?5.5:3.4)*ctx.dt/Math.max(1,Math.hypot(strafe,step));
    const dx=(Math.sin(yaw)*step-Math.cos(yaw)*strafe)*scale;
    const dz=(Math.cos(yaw)*step+Math.sin(yaw)*strafe)*scale;
    for(const axis of [0,2] as const) {
      const delta=axis===0?dx:dz;
      if(!delta)continue;
      const end:Vec3=[...pos];end[axis]+=delta+Math.sign(delta)*0.32;
      if(!ctx.raycast(pos,end))pos[axis]+=delta;
    }
    const floor=ctx.raycast([pos[0],pos[1]+0.25,pos[2]],[pos[0],pos[1]-1.5,pos[2]]);
    const grounded=!!floor && pos[1]<=floor.point[1]+0.90;
    data.vertical=grounded && (data.vertical??0)<=0 ? (jump?4.7:0) : (data.vertical??0)+ctx.gravity*ctx.dt;
    pos[1]+=data.vertical*ctx.dt;
    if(floor)pos[1]=Math.max(pos[1],floor.point[1]+0.875);
    if(pos[1]<-6){pos[0]=ctx.camera.position[0];pos[1]=ctx.camera.position[1]-0.63;pos[2]=ctx.camera.position[2];data.vertical=0;}
    const forward:Vec3=[Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),Math.cos(yaw)*Math.cos(pitch)];
    return {data,player:{position:pos,forward,capsule:{radius:0.32,height:1.75},launchOffset:[0,0.63,0]},actions};
  }
};
