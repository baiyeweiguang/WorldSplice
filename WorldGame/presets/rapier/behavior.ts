import { z } from "zod";
import { runModule } from "./module-vm.ts";
import type { WorldState } from "./state.ts";
import type { Contact, GameEvent, Pose } from "./game-contract.ts";

type Module = NonNullable<WorldState["modules"]>[number];
type Progress = NonNullable<WorldState["progress"]>;
type Instance = Progress[string];
type Vec3 = [number, number, number];
const vector = z.tuple([z.number(), z.number(), z.number()]);
const change = z.object({
  data: z.record(z.string(), z.json()), remove: z.boolean(),
  forces: z.array(z.object({ type: z.enum(["impulse", "velocity", "angularVelocity"]), value: vector })).max(32),
  timers: z.array(z.object({ delay: z.int().positive(), event: z.string().min(1).max(80) })).max(64),
  shots: z.array(z.object({ direction: vector, speed: z.number().positive().max(512), life: z.int().positive().max(3600) })).max(8),
});
export interface BehaviorEffects {
  force(id: string, type: "impulse" | "velocity" | "angularVelocity", value: Vec3): void;
  removed(id: string, hidden: boolean): void;
  pose(id: string): Pose | undefined;
  nearby(id: string, tag: string, radius: number): Contact[];
  fire(id: string, direction: Vec3, speed: number, life: number): void;
}
function actors(world: WorldState) {
  const player = world.modules?.find(m => m.player)?.player;
  return player ? [...world.entities, { id: "player", ...player }] : world.entities;
}
const dataSchema = z.record(z.string(), z.json());
// Pass input as JSON text, so user-defined object keys are always data.
function literal(value: unknown) { return "JSON.parse(" + JSON.stringify(JSON.stringify(value)) + ")"; }

/** The clock owns all persistent state; guest closures are recreated for each batch. */
export class BehaviorClock {
  private progress: Progress;
  private initialProgress: Progress;
  private modules = new Map<string, Module>();
  private bindings = new Map<string, string>();
  private events = new Map<string, "interact"[]>();
  private gameEvents = new Map<string, GameEvent[]>();
  private suspended = new Set<string>();
  private prepared?: { revision: number; instances: Map<string, Instance>; held: Set<string> };
  error?: string;

  constructor(world: WorldState) {
    this.progress = Object.assign(Object.create(null), structuredClone(world.progress ?? {}));
    for (const [id, instance] of Object.entries(this.progress)) {
      if (instance.inputs?.length) this.events.set(id, instance.inputs);
      if (instance.events?.length) this.gameEvents.set(id, instance.events);
      delete instance.inputs;
      delete instance.events;
    }
    this.initialProgress = structuredClone(this.progress);
    this.configure(world);
  }

  /** Replace the saved baseline used by a later round restart without touching live state. */
  setBaseline(world: WorldState) {
    this.initialProgress = Object.assign(Object.create(null), structuredClone(world.progress ?? {}));
    for (const instance of Object.values(this.initialProgress)) {
      delete instance.inputs;
      delete instance.events;
    }
  }

  /** Restore behavior data, timers, queued events and removed flags to the saved baseline. */
  reset(world: WorldState) {
    this.progress = Object.assign(Object.create(null), structuredClone(this.initialProgress));
    this.modules = new Map();
    this.bindings = new Map();
    this.events.clear();
    this.gameEvents.clear();
    this.suspended.clear();
    this.prepared = undefined;
    this.error = undefined;
    this.configure(world);
  }

  prepare(world: WorldState) {
    if (this.prepared?.revision === world.revision) return;
    const instances = new Map<string, Instance>();
    const held = new Set<string>();
    const definitions = new Map(world.modules?.map(m => [m.id, m]));
    for (const e of actors(world)) {
      const old = this.progress[e.id];
      if (!e.behavior) continue;
      const m = definitions.get(e.behavior)!;
      const version = m.behavior!.stateVersion;
      // An untouched instance can receive its first input between prepare and commit.
      if (this.bindings.get(e.id) === e.behavior && this.modules.get(e.behavior)?.behavior?.stateVersion !== version) held.add(e.id);
      if (!old || old.behavior !== e.behavior) continue;
      if (old.version === version) continue;
      const data = dataSchema.parse(runModule(m.behavior!.code, m.entry,
        `if(typeof mod.migrateState!=="function") throw Error("Missing migrateState"); return mod.migrateState(${literal(old.data)},${old.version})`));
      instances.set(e.id, { ...old, data, version });
    }
    this.prepared = { revision: world.revision, instances, held };
  }

  discard() { this.prepared = undefined; }

  configure(world: WorldState) {
    this.prepare(world);
    for (const [id, state] of this.prepared!.instances) this.progress[id] = state;
    this.discard();
    this.modules = new Map(world.modules?.filter(m => m.behavior).map(m => [m.id, m]));
    const previous = this.bindings;
    this.bindings = new Map(actors(world).flatMap(e => e.behavior ? [[e.id, e.behavior] as const] : []));
    for (const id of this.gameEvents.keys()) {
      if (!this.bindings.has(id) || (previous.has(id) && previous.get(id) !== this.bindings.get(id))) this.gameEvents.delete(id);
    }
    for (const id of this.events.keys()) {
      if (!this.bindings.has(id) || (previous.has(id) && previous.get(id) !== this.bindings.get(id))) this.events.delete(id);
    }
    for (const [id, behavior] of this.bindings) {
      if (this.progress[id] && this.progress[id].behavior !== behavior) delete this.progress[id];
      const def = this.modules.get(behavior)!.behavior!;
      if (def.initialState && !this.progress[id]) this.progress[id] = {behavior, version:def.stateVersion,
        data:structuredClone(def.initialState), timers:[], removed:false};
    }
    this.suspended.clear();
    this.error = undefined;
  }

  get active() { return this.bindings.size > 0; }
  state(id: string) { return this.progress[id]?.data; }
  bars() {
    return [...this.bindings].flatMap(([id, binding]) => {
      const bar = this.modules.get(binding)?.behavior?.bar;
      return bar && !this.removed(id) ? [{id, bar}] : [];
    });
  }
  enqueue(id: string, event: GameEvent) {
    if (!this.bindings.has(id) || this.removed(id)) return;
    const queue = this.gameEvents.get(id) ?? [];
    if (queue.length < 256) queue.push(event);
    this.gameEvents.set(id, queue);
  }
  removed(id: string) { return this.bindings.has(id) && this.progress[id]?.removed === true; }
  checkpoint(): Progress {
    const saved: Progress = Object.assign(Object.create(null), structuredClone(this.progress));
    for (const [id, events] of this.events) {
      const behavior = this.bindings.get(id)!;
      const instance = saved[id] ??= { behavior, version: this.modules.get(behavior)!.behavior!.stateVersion, data: {}, removed: false, timers: [] };
      instance.inputs = [...events];
    }
    for (const [id, events] of this.gameEvents) {
      const behavior = this.bindings.get(id)!;
      const instance = saved[id] ??= {behavior, version:this.modules.get(behavior)!.behavior!.stateVersion, data:{}, removed:false, timers:[]};
      instance.events = structuredClone(events);
    }
    return saved;
  }
  interact(id: string) {
    if (!this.bindings.has(id) || this.removed(id)) return;
    const queue = this.events.get(id) ?? [];
    if (queue.length < 16) queue.push("interact");
    this.events.set(id, queue);
  }

  step(tick: number, effects: BehaviorEffects) {
    if (!this.active) return;
    const groups = new Map<Module, { id: string; pose: Pose; nearby: Contact[]; state: Instance; events: (string | GameEvent)[] }[]>();
    for (const [id, behavior] of this.bindings) {
      const m = this.modules.get(behavior)!;
      if (this.removed(id) || this.suspended.has(behavior) || this.prepared?.held.has(id)) continue;
      const prior = this.progress[id];
      const due = prior?.timers.filter(t => t.tick <= tick) ?? [];
      const events = [...(this.events.get(id) ?? []), ...(this.gameEvents.get(id) ?? []), ...due.map(t => t.event)];
      if (!events.length && !m.behavior!.ticks) continue;
      const pose = effects.pose(id);
      if (!pose) continue;
      const sense = m.behavior!.sense;
      const state = prior ?? { behavior, version: m.behavior!.stateVersion, data: {}, removed: false, timers: [] };
      const group = groups.get(m) ?? [];
      group.push({ id, pose, nearby:sense ? effects.nearby(id,sense.tag,sense.radius) : [], state, events });
      groups.set(m, group);
      this.events.delete(id);
      this.gameEvents.delete(id);
    }
    for (const [m, group] of groups) {
      try {
        const input = group.map(e => ({ id: e.id, ...e.pose, nearby:e.nearby, data: e.state.data, events: e.events }));
        const result = z.array(change).length(group.length).parse(runModule(m.behavior!.code, m.entry, `
          return ${literal(input)}.map(e => {
            const output={remove:false,timers:[],forces:[],shots:[]};
            const ctx={id:e.id,position:e.position,forward:e.forward,nearby:e.nearby,tick:${tick},state:e.data,
              fire(direction,speed,life){output.shots.push({direction,speed,life})},
              remove(){output.remove=true},after(delay,event){output.timers.push({delay,event})},
              angularVelocity(value){output.forces.push({type:"angularVelocity",value})},
              velocity(value){output.forces.push({type:"velocity",value})},impulse(value){output.forces.push({type:"impulse",value})}};
            const sync = result => { if(result && typeof result.then === "function") throw Error("World hooks must be synchronous") };
            for(const event of e.events) {
              if(output.remove) break;
              if(typeof event==="string") sync(mod.onEvent?.(ctx,event));
              else if(event.type==="hit") sync(mod.onHit?.(ctx,event));
              else sync(mod.onAction?.(ctx,event));
            }
            if(!output.remove) sync(mod.onTick?.(ctx));
            return {...output,data:ctx.state};
          })`, 12));
        const updates = result.map((r, i) => {
          const timers = [...group[i].state.timers.filter(t => t.tick > tick), ...r.timers.map(t => ({ tick: tick + t.delay, event: t.event }))];
          if (timers.length > 64 || timers.some(t => !Number.isSafeInteger(t.tick))) throw new Error("Timer limit exceeded");
          return { ...group[i].state, data: r.data, timers: r.remove ? [] : timers, removed: r.remove };
        });
        for (const [i, r] of result.entries()) {
          const { id } = group[i];
          for (const f of r.forces) effects.force(id, f.type, f.value);
          for (const shot of r.shots) effects.fire(id, shot.direction, shot.speed, shot.life);
          this.progress[id] = updates[i];
          if (r.remove) effects.removed(id, true);
        }
      } catch (error) {
        this.error = m.entry + ": " + String(error);
        this.suspended.add(m.id);
      }
    }
  }
}
