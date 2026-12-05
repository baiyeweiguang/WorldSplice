import { Bone, BoxGeometry, Group, Mesh, MeshBasicMaterial, Skeleton } from "three";
import type { WorldClient } from "@worldsplice/client";

export default {
  mount(api) {
    api.camera.position.set(0, 1.5, 8);
    api.camera.lookAt(0, 1.5, 0);
    function mesh(width:number,height:number,depth:number,color:number) {
      return new Mesh(new BoxGeometry(width,height,depth),new MeshBasicMaterial({ color }));
    }
    const vehicle=mesh(1.6,1.8,2.4,0x4068b0);
    vehicle.position.set(0,0.9,2.5);
    api.scene.add(vehicle);
    api.registerEntity({
      id:"car",root:vehicle,semanticClass:"vehicle",bbox:{center:[0,0,0],halfSize:[0.8,0.9,1.2]},
    });
    const actor=new Group();
    const body=mesh(0.4,1.6,0.3,0xf09057);
    body.position.y=0.8;
    const shoulder=new Bone(),hand=new Bone();
    shoulder.position.set(0,1.3,0);
    hand.position.x=0.6;
    const arm=mesh(0.6,0.12,0.12,0xf09057);
    arm.position.x=0.3;
    shoulder.add(hand,arm);
    actor.add(body,shoulder);
    api.scene.add(actor);
    api.registerEntity({
      id:"walker",root:actor,semanticClass:"human",bbox:{center:[0,0.8,0],halfSize:[0.4,0.8,0.2]},
      skeleton:new Skeleton([shoulder,hand]),
    });
    const second=mesh(0.4,1.2,0.4,0x20c0a0);
    second.position.set(2.2,0.6,0);
    let secondRegistration:ReturnType<typeof api.registerEntity>|undefined;
    let tick=api.world.tick,failDraw=false;
    return {
      step(_dt,nextTick){tick=nextTick;},
      observe(){return {game:{tick}};},
      syncScene(){
        if(failDraw)throw Error("Fixture rejected the revision's first draw");
        const turn=Math.min(1,tick/40)*Math.PI/2;
        vehicle.rotation.y=turn;
        shoulder.rotation.z=turn;
        actor.position.x=tick<65 ? -2 : 0;
        if(tick>=65 && tick<180 && !secondRegistration){
          api.scene.add(second);
          secondRegistration=api.registerEntity({id:"walker-2",root:second,semanticClass:"human"});
        } else if(tick>=180 && secondRegistration){
          secondRegistration.dispose();
          secondRegistration=undefined;
          second.removeFromParent();
        }
      },
      prepareRevision({next}){
        if(next.gravity>=-40)return;
        const temporary=new Group();
        return {
          commit(){
            api.scene.add(temporary);
            api.registerEntity({id:"aborted-actor",root:temporary,semanticClass:"prop"});
            failDraw=true;
          },
          discard(){
            temporary.removeFromParent();
            failDraw=false;
          },
        };
      },
    };
  },
} satisfies WorldClient;
