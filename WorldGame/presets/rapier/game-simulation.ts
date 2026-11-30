import { z } from "zod";
import { actorPose, roundState, vec3, type Pose, type RoundState, type Vec3 } from "./game-contract.ts";
import { runModule } from "./module-vm.ts";
import type { WorldState } from "./state.ts";

const result = z.object({
  data:z.record(z.string(),z.json()), player:actorPose.nullable().optional(),
  actions:z.array(z.object({action:z.string().min(1).max(80),phase:z.enum(["pressed","released"])})).max(64).optional(),
  round: roundState.optional(), restart: z.boolean().optional(),
});
const ray = z.tuple([vec3,vec3,z.string()]);
type State = NonNullable<WorldState["gameState"]>;
type Query = (from:Vec3,to:Vec3,ignore:string)=>unknown;

/** One deterministic workspace entry runs on the browser and CLI physics clocks. */
export class GameSimulation {
  private entry?: NonNullable<WorldState["modules"]>[number];
  private initial: State;
  private saved: State;
  private roundState: RoundState = { phase: "playing", result: null };
  private restartRequested = false;
  error?: string;
  constructor(world:WorldState) {
    this.initial = structuredClone(world.gameState ?? {data:{},inputs:[]});
    this.saved = structuredClone(this.initial);
    this.roundState = this.saved.round ?? { phase: "playing", result: null };
    this.configure(world);
  }
  configure(world:WorldState) {
    this.entry = world.modules?.find(m=>m.plugin?.role==="simulation");
    this.error = undefined;
  }
  setBaseline(world: WorldState) {
    this.initial = structuredClone(world.gameState ?? {data:{},inputs:[]});
  }
  reset(world: WorldState) {
    this.initial = structuredClone(world.gameState ?? this.initial);
    this.saved = structuredClone(this.initial);
    this.roundState = { phase: "playing", result: null };
    this.saved.round = this.roundState;
    this.restartRequested = false;
    this.configure(world);
  }
  get active() { return Boolean(this.entry); }
  get data() { return this.saved.data; }
  get round() { return this.roundState; }
  input(value:unknown) {
    if (!this.active || this.saved.inputs.length>=256) return;
    const event = z.json().parse(value);
    if (event && typeof event === "object" && !Array.isArray(event) && (event as {type?: unknown}).type === "restart") {
      this.restartRequested = true;
      this.saved.inputs = [];
      return;
    }
    if (JSON.stringify(event).length<=4096) this.saved.inputs.push(event);
  }
  takeRestart() {
    const requested = this.restartRequested;
    this.restartRequested = false;
    return requested;
  }
  checkpoint() { return structuredClone(this.saved); }
  step(tick:number,world:WorldState,player:Pose|undefined,query:Query,progress:unknown) {
    if (!this.entry?.plugin || this.error) return;
    const input = {tick,dt:1/60,camera:world.camera,gravity:world.gravity,player,
      data:this.saved.data,inputs:this.saved.inputs,progress,round:this.roundState};
    const invocation = "const ctx=JSON.parse("+JSON.stringify(JSON.stringify(input))+");" +
      "ctx.raycast=(from,to,ignore='player')=>JSON.parse(worldQuery(JSON.stringify([from,to,ignore])));return mod.step(ctx)";
    try {
      const output = result.parse(runModule(this.entry.plugin.code,this.entry.entry,invocation,80,
        args=>query(...ray.parse(args))));
      this.saved = {data:output.data,inputs:[]};
      if (output.round) {
        this.roundState = output.round;
        this.saved.round = output.round;
      } else this.saved.round = this.roundState;
      return output;
    } catch (error) { this.error = this.entry.entry+": "+String(error); }
  }
}
