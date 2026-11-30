import * as RAPIER from "@dimforge/rapier3d-compat";
import { prepareModuleVM } from "./module-vm.ts";
import { PhysicsWorld } from "./physics.ts";
import type { WorldState } from "./state.ts";

let rapierReady: Promise<void> | undefined;

function simulationState(world:WorldState) {
  const {release,checkpoint,pendingInputs,...state}=world as WorldState & {
    release?:unknown;checkpoint?:unknown;pendingInputs?:unknown;
  };
  return state;
}

export async function create(world: WorldState, assets: Record<string, ArrayBuffer>) {
  await prepareModuleVM(assets.rule_vm);
  // compat embeds the WASM in the published library, so no external physics asset is needed.
  rapierReady ??= (RAPIER.init as unknown as (options: Record<string, never>) => Promise<void>)({});
  await rapierReady;
  let physics=new PhysicsWorld(simulationState(world));
  return {
    get physics(){return physics;},
    restore(state:WorldState){physics.restore(simulationState(state));},
    reconcile(next:WorldState,changed:Set<string>){physics.reconcile(simulationState(next),changed);},
    rebuild(baseline:WorldState,live:WorldState){
      const next=new PhysicsWorld(simulationState(baseline));
      try{next.restore(simulationState(live));}catch(error){next.dispose();throw error;}
      physics.dispose();physics=next;
    },
    dispose:()=>physics.dispose(),
  };
}

export default { create };
