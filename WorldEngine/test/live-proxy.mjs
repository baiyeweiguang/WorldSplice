import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Bone, Group, Matrix4, Scene, Skeleton, Vector3, Quaternion } from "three";
import { EntityRegistry } from "../src/browser/entity-registry.ts";
import { createGBufferRelay } from "../src/browser/server/gbuffer-relay.ts";
import { liveChannelLayout } from "../src/capture-channels.ts";
import { LIVE_FORMAT, decodeLiveFrame, encodeLiveFrame } from "../src/live-gbuffer.ts";
import { packBoxes, packSkeletons, readProxyChannels } from "../src/proxy-channels.ts";
import { worldSchema } from "../src/world/state.ts";

const baseline = worldSchema.parse(JSON.parse(await readFile(new URL("../examples/world-seed.json", import.meta.url))));
const matrix = new Matrix4().toArray();
const size = { width:1, height:1 };
const base = {
  ...size, format:LIVE_FORMAT, frame:0, tick:baseline.tick, streamId:randomUUID(), roundId:randomUUID(),
  worldId:baseline.worldId, worldRevision:baseline.revision, baselineRevision:baseline.revision,
  tickRate:60, state:{}, camera:baseline.camera,
  projection:{ view:matrix, projection:matrix, viewport:[0,0,1,1], coordinates:"three-rh-y-up" },
};
const car = { id:"car", index:2, semanticClass:"vehicle", bbox:true };
const box = { index:2, center:[1,2,3], rotation:[0,0,0,1], halfSize:[0.5,1,2] };

function packet(header, names, structure = {}) {
  const channels = liveChannelLayout(names, size, structure);
  const last = channels.at(-1);
  const payload = new Uint8Array(last.offset + last.byteLength);
  for (const channel of channels) {
    if (structure[channel.name]) payload.set(structure[channel.name].bytes, channel.offset);
  }
  return Buffer.from(encodeLiveFrame({ ...base, ...header, channels }, payload));
}

test("one layout supports pixel-only, mixed, and empty pose frames", () => {
  const rgb = decodeLiveFrame(packet({ registryRevision:0 }, ["rgb"]));
  assert.equal(rgb.header.format, LIVE_FORMAT);
  assert.equal(rgb.pixels.length, 3);
  const empty = decodeLiveFrame(packet({ registryRevision:0, registry:[] }, ["bbox3d","skeleton3d"],
    { bbox3d:packBoxes([]), skeleton3d:packSkeletons([]) }));
  assert.equal(empty.pixels.length, 0);
  assert.deepEqual(readProxyChannels(empty.header.channels,empty.pixels,new Map()), { boxes:[],skeletons:[] });

  const structure = { bbox3d:packBoxes([box]), skeleton3d:packSkeletons([]) };
  const mixed = decodeLiveFrame(packet({ registryRevision:1, registry:[car] }, ["semantic","bbox3d","skeleton3d"], structure));
  assert.deepEqual(mixed.header.channels.map(c => [c.name,c.offset,c.byteLength,c.count]), [
    ["semantic",0,2,undefined], ["bbox3d",2,42,1], ["skeleton3d",44,0,0],
  ]);
  assert.deepEqual(readProxyChannels(mixed.header.channels,mixed.pixels,new Map([[2,car]])), { boxes:[box],skeletons:[] });
  assert.throws(() => decodeLiveFrame(packet({ format:"previous-format",registryRevision:0 }, ["rgb"])));
  assert.throws(() => decodeLiveFrame(packet({ registryRevision:1 }, ["bbox3d"],
    { bbox3d:{ bytes:structure.bbox3d.bytes,count:2 } })), /proxy channel length/);
});

test("registry preserves identity across spawn and rollback and reads animated world transforms", () => {
  const scene = new Scene();
  const registry = new EntityRegistry(scene);
  const vehicle = new Group(), actor = new Group();
  const shoulder = new Bone(), hand = new Bone();
  hand.position.set(1,0,0);
  shoulder.add(hand);
  actor.add(shoulder);
  scene.add(vehicle,actor);
  vehicle.position.set(0,0,2);
  vehicle.rotation.y = Math.PI / 2;
  vehicle.scale.set(2,3,4);
  const registration = registry.register({ id:"car",root:vehicle,semanticClass:"vehicle",
    bbox:{ center:[0,0,1],halfSize:[0.5,1,2] } });
  registry.register({ id:"actor",root:actor,semanticClass:"human",skeleton:new Skeleton([shoulder,hand]) });
  assert.throws(() => registry.register({ id:"actor",root:new Group(),semanticClass:"human" }), /Duplicate/);
  assert.match(registry.inspect("actor").diagnostics[0].error,/Duplicate/);
  const duplicateClass = new Group();
  scene.add(duplicateClass);
  const extra = registry.register({ id:"a-second-actor",root:duplicateClass,semanticClass:"human" });
  const read = () => {
    scene.updateMatrixWorld(true);
    const { registry:snapshot, structure } = registry.sample(["semantic","bbox3d","skeleton3d"]);
    const sample = decodeLiveFrame(packet({ registryRevision:snapshot.revision,registry:snapshot.entities },
      ["semantic","bbox3d","skeleton3d"],structure));
    return { snapshot, ...readProxyChannels(sample.header.channels,sample.pixels,
      new Map(snapshot.entities.map(entry => [entry.index,entry]))) };
  };
  const first = read();
  const carIndex = registry.semanticId(vehicle);
  const actorIndex = registry.semanticId(hand);
  assert.deepEqual(first.boxes[0].halfSize,[1,3,8]);
  assert.ok(Math.abs(first.boxes[0].center[0]-4)<1e-5);
  const forward = new Vector3(0,0,1).applyQuaternion(new Quaternion().fromArray(first.boxes[0].rotation));
  assert.ok(forward.distanceTo(new Vector3(1,0,0))<1e-5);
  assert.notEqual(registry.semanticId(duplicateClass),actorIndex);
  assert.deepEqual(first.snapshot.entities.find(e => e.id==="actor").joints.map(j => j.parent),[-1,0]);
  shoulder.rotation.z = Math.PI/2;
  extra.dispose();
  const after = read();
  assert.equal(registry.semanticId(vehicle),carIndex);
  assert.equal(registry.semanticId(hand),actorIndex);
  assert.ok(after.snapshot.revision > first.snapshot.revision);
  assert.ok(after.skeletons[0].joints[1][1]>0.99);
  actor.visible=false;
  assert.deepEqual(read().skeletons,[]);
  assert.equal(registry.inspect("actor").entities[0].status,"hidden");

  const checkpoint = registry.checkpoint();
  registration.dispose();
  assert.equal(registry.inspect("car").count,0);
  registry.restore(checkpoint);
  assert.equal(registry.inspect("car").count,1);
  registration.dispose();
  assert.equal(registry.inspect("car").count,0);
});

test("declared proxies resolve tagged roots in an existing world", () => {
  const scene = new Scene();
  const model = new Group(), mesh = new Group();
  model.userData.entityId = mesh.userData.entityId = "frozen";
  mesh.userData.semanticGroup = "part";
  model.add(mesh);
  scene.add(model);
  const registry = new EntityRegistry(scene);
  const world = [{ id:"frozen",proxy:{ semanticClass:"prop",bbox:{ center:[0,0,0],halfSize:[1,1,1] } } }];
  registry.bindWorld(world);
  const sample = registry.sample(["semantic","bbox3d"]);
  const bound = sample.registry.entities.find(entity => entity.id === "frozen");
  assert.equal(registry.semanticId(mesh),bound.index);
  assert.equal(bound.semanticClass,"prop");
  assert.equal(sample.structure.bbox3d.count,1);
  assert.equal(registry.inspect("frozen").entities[0].source,"declared");

  const other = new Group();
  other.userData.entityId = "frozen";
  scene.add(other);
  registry.bindWorld(world);
  assert.equal(registry.sample(["bbox3d"]).structure.bbox3d.count,0);
  assert.match(registry.inspect("frozen").diagnostics[0].error,/Multiple nodes/);
});

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  packets = [];
  send(data) { this.packets.push(decodeLiveFrame(data)); }
  close(code) { this.readyState = 3; this.code = code; this.emit("close"); }
}

test("relay supplies the latest dictionary to late and backlogged subscribers", () => {
  const attach = createGBufferRelay();
  const source = new Socket(), slow = new Socket();
  attach("test",source,true);
  attach("test",slow,false);
  const names = ["bbox3d"];
  const structure = { bbox3d:packBoxes([box]) };
  const publish = (header, data = structure) => source.emit("message", packet(header,names,data), true);
  publish({ baseline,registryRevision:1,registry:[car] });
  assert.equal(slow.packets.at(-1).header.registry[0].id,"car");
  slow.bufferedAmount=1e8;
  const next = { ...car,id:"new-car" };
  publish({ frame:1,tick:base.tick+1,registryRevision:2,registry:[next] });
  slow.bufferedAmount=0;
  publish({ frame:2,tick:base.tick+2,registryRevision:2 });
  const late = new Socket();
  attach("test",late,false);
  for (const peer of [slow,late]) {
    const { header,pixels } = peer.packets.at(-1);
    assert.equal(header.frame,2);
    assert.deepEqual(header.baseline,peer === late ? baseline : undefined);
    assert.deepEqual(header.registry,[next]);
    assert.deepEqual(readProxyChannels(header.channels,pixels,new Map([[next.index,next]])).boxes,[box]);
  }
  publish({ frame:3,tick:base.tick+3,registryRevision:2 }, { bbox3d:packBoxes([{ ...box,index:3 }]) });
  assert.equal(source.code,1003);
});

test("relay can replay metadata whose combination would exceed one frame header", () => {
  const relay = createGBufferRelay();
  const source = new Socket(), peer = new Socket();
  relay("budget",source,true);
  const publish = (header) => source.emit("message",packet(header,["semantic"]),true);
  publish({ baseline,registryRevision:0,registry:[] });
  const registry = Array.from({ length:10500 }, (_, n) => ({
    id: "x".repeat(220) + n, index:n+2, bbox:false,
  }));
  publish({ frame:1,tick:base.tick+1,registryRevision:1,registry });
  publish({ frame:2,tick:base.tick+2,registryRevision:1,state:{ game:{ data:"w".repeat(2 * 1024 * 1024) } } });
  relay("budget",peer,false);
  assert.deepEqual(peer.packets.map(({header}) => header.frame),[0,1,2]);
  assert.equal(peer.packets[1].header.registry.length,registry.length);
});
