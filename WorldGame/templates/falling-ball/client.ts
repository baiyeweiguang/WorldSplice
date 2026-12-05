import {Mesh,MeshBasicMaterial,SphereGeometry,BoxGeometry} from "three";
import type {RevisionUpdate,WorldClient,WorldClientApi} from "@worldsplice/client";
import type {Json} from "@worldsplice/sdk";

function otherSettings(world:WorldClientApi["world"]) {
  const {gravity,revision,...settings}=world;
  return settings;
}

export default {
  mount(api) {
    const radius=0.5;
    const ball=new Mesh(new SphereGeometry(radius,32,24),new MeshBasicMaterial({color:0xff8000}));
    const floor=new Mesh(new BoxGeometry(20,0.2,20),new MeshBasicMaterial({color:0x777777}));
    floor.position.y=-0.1;
    api.scene.add(ball,floor);
    api.registerEntity({id:"ball",root:ball,semanticClass:"prop",bbox:{center:[0,0,0],halfSize:[radius,radius,radius]}});
    api.registerEntity({id:"floor",root:floor,semanticClass:"terrain"});
    api.surface(ball,{albedo:[1,0.5,0],metallic:0.13,roughness:0.31});
    api.camera.position.set(0,2,8);api.camera.lookAt(0,2,0);
    api.camera.near=0.1;api.camera.far=25;api.camera.updateProjectionMatrix();
    let height=3,velocity=0,inputTick=-1,gravity=api.world.gravity;
    function save(){return {version:1,height,velocity,inputTick};}
    function restore(checkpoint:Json|undefined){
      if(checkpoint===undefined)return;
      const state=checkpoint as Partial<ReturnType<typeof save>>;
      if(!state || (state.version!==undefined && state.version!==1) ||
        typeof state.height!=="number" || typeof state.velocity!=="number" || typeof state.inputTick!=="number")
        throw Error("Unsupported falling ball checkpoint");
      ({height,velocity,inputTick}=state as ReturnType<typeof save>);
    }
    restore(api.checkpoint);
    return {
      step(dt,tick,inputs){
        if(inputs.includes("bounce")){velocity=4;inputTick=tick;}
        velocity+=gravity*dt;
        height+=velocity*dt;
        if(height<=radius){height=radius;velocity=0;}
      },
      syncScene(){ball.position.y=height;},
      observe(){return {game:save(),bodies:[{id:"ball",position:[0,height,0],rotation:[0,0,0,1],velocity:[0,velocity,0]}]};},
      save,
      restore,
      prepareRevision({previous,next}:RevisionUpdate){
        if(JSON.stringify(otherSettings(previous))!==JSON.stringify(otherSettings(next)))return;
        const oldGravity=gravity;
        let applied=false;
        return {
          commit(){applied=true;gravity=next.gravity;},
          discard(){if(applied)gravity=oldGravity;},
        };
      },
    };
  },
} satisfies WorldClient;
