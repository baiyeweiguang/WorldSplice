import {Vector3} from "three";
import type {RestoreContext,RevisionUpdate} from "@worldsplice/client";
import {bindInput,deviceInput} from "./input";
import {authoredBodies,checkpointWorld} from "./checkpoint";
import {createHud} from "./hud";
import {buildScene} from "./scene";
import type {Client,Item,PresetWorld} from "./view-types";

function worldSettings(world:PresetWorld) {
  const {revision,entities,geometry,modules,gravity,ground,physicsOrigin,...settings}=world;
  return settings;
}

function collisionState(entity:Item|undefined) {
  return entity && [entity.position,entity.rotation,entity.scale,entity.shape,entity.body,entity.collisionBoxes,entity.behavior];
}

export default {
  async mount(api:Client) {
    const stage=await buildScene(api);
    const hud=createHud(api,stage.entities);
    if(!api.hostInput)bindInput(api.canvas,api.input);
    let baseline=api.world,authored=authoredBodies(baseline);
    // Only this template imports a rigid-body backend. Its dependencies are frozen in the world release.
    const simulation=await api.libraries.physics.create(baseline,api.assets);
    if(api.checkpoint!==undefined)simulation.restore(checkpointWorld(baseline,api.checkpoint,baseline.tick));
    let frame=simulation.physics.liveState();
    function save() {
      return JSON.parse(JSON.stringify({version:1,revision:baseline.revision,authored,...simulation.physics.checkpoint()}));
    }
    return {
      step(_dt:number,_tick:number,inputs:Array<{type?:string;id?:string}>) {
        const {physics}=simulation;
        for(const event of inputs) {
          if(event.type==="interact" && event.id)physics.behavior.interact(event.id);
          else physics.game.input(event);
        }
        physics.advance(1);
        if(physics.game.error || physics.behavior.error)throw Error(physics.game.error ?? physics.behavior.error);
      },
      observe(){return frame;},
      save,
      restore(checkpoint:unknown,{tick}:RestoreContext){
        simulation.restore(checkpointWorld(baseline,checkpoint,tick));
      },
      async prepareRevision(update:RevisionUpdate<PresetWorld>){
        const {previous,next}=update;
        const rules=(world:PresetWorld)=>world.modules?.find(module=>module.plugin?.role==="simulation")?.version;
        if(JSON.stringify(worldSettings(previous))!==JSON.stringify(worldSettings(next)) || rules(previous)!==rules(next))return;
        const before=new Map(previous.entities.map(entity=>[entity.id,entity]));
        const after=new Map(next.entities.map(entity=>[entity.id,entity]));
        const changed=new Set([...new Set([...before.keys(),...after.keys()])].filter(id=>
          JSON.stringify(collisionState(before.get(id)))!==JSON.stringify(collisionState(after.get(id)))));
        const definitions=(world:PresetWorld)=>world.modules?.filter(module=>module.behavior || module.player);
        const behaviorChanged=JSON.stringify(definitions(previous))!==JSON.stringify(definitions(next));
        const updateHud=behaviorChanged || [...changed].some(id=>!before.has(id) || !after.has(id) || before.get(id)?.behavior!==after.get(id)?.behavior);
        const updatePhysics=changed.size>0 || behaviorChanged || previous.gravity!==next.gravity || previous.ground.size!==next.ground.size;
        const scene=await stage.prepareRevision(update);
        const nextAuthored=authoredBodies(next),previousAuthored=authored;
        let attempted=false,rollback:PresetWorld|undefined;
        return {
          commit(){
            if(updatePhysics)rollback=checkpointWorld(previous,save(),simulation.physics.tick);
            attempted=true;
            simulation.reconcile(next,changed);
            scene.commit();
            if(updateHud)hud.setWorld(next);
            baseline=next;authored=nextAuthored;
          },
          discard(){
            scene.discard();
            if(!attempted)return;
            if(rollback)simulation.rebuild(previous,rollback);
            else simulation.reconcile(previous,new Set());
            if(updateHud)hud.setWorld(previous);
            baseline=previous;authored=previousAuthored;
          },
        };
      },
      deviceInput,
      dispose:simulation.dispose,
      syncScene() {
        frame=simulation.physics.liveState();
        stage.update(frame);
        if(frame.player) {
          const eye=api.camera.position.fromArray(frame.player.position);
          eye.y+=0.63;
          api.camera.lookAt(new Vector3().fromArray(frame.player.forward).add(eye));
        }
        api.camera.updateMatrixWorld();
        hud.update(frame);
      },
      overlay:hud.overlay,
    };
  }
};
