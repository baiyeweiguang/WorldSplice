// Run from WorldEngine. Exercise Agent tools, the game iframe, the WebSocket and the inspector.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright-core";
import { Matrix4, Quaternion, Vector3 } from "three";
import { createServer } from "vite";
import { WebSocket } from "ws";
import { createWorldToolDefinitions } from "../../WorldAgent/pi/packages/coding-agent/dist/core/tools/world-state.js";
import { agentApi } from "../src/browser/build/vite-host.ts";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
import { decodeLiveFrame, LIVE_FORMAT } from "../src/live-gbuffer.ts";
import { readProxyChannels } from "../src/proxy-channels.ts";
import { seedGame } from "../src/cli/seed-game.ts";

await using temp=await mkdtempDisposable(join(tmpdir(),"worldsplice-proxy-"));
const worldId="proxy-fixture";
const workspace=join(temp.path,"worlds",worldId);
const token=randomUUID();
await mkdir(join(workspace,"game"),{recursive:true});
await copyFile(new URL("./fixtures/proxy-world.ts",import.meta.url),join(workspace,"game","client.ts"));
const seed=JSON.parse(await readFile("examples/world-seed.json","utf8"));
const initial=await seedGame(workspace,{...seed,worldId,entities:[]});
await writeFile(join(workspace,"state.json"),JSON.stringify(initial));
await writeFile(join(workspace,"WORLD.md"),"# Proxy fixture");
process.env.WORLDSPLICE_RENDER_PROFILE="preview";
const server=await createServer({configFile:false,root:resolve("src/browser"),cacheDir:join(temp.path,"vite"),
  plugins:[agentApi(join(temp.path,"WorldEngine"),()=>token,undefined,workspace)],optimizeDeps:browserDeps,logLevel:"error",
  server:{host:"127.0.0.1",port:0,fs:{allow:[resolve("."),temp.path]},hmr:false}});
const subscribers=[];
let browser;

async function until(condition,label) {
  const deadline=Date.now()+15000;
  while(Date.now()<deadline) {
    const value=condition();
    if(value)return value;
    await setTimeout(30);
  }
  assert.fail("Timed out waiting for "+label);
}

function project(frame,point) {
  const view=new Vector3(...point).applyMatrix4(new Matrix4().fromArray(frame.projection.view));
  const screen=view.clone().applyMatrix4(new Matrix4().fromArray(frame.projection.projection));
  const x=Math.floor((screen.x+1)*frame.width/2);
  const y=Math.floor((1-screen.y)*frame.height/2);
  return {pixel:y*frame.width+x,z:-view.z};
}

try {
  await server.listen();
  const url=server.resolvedUrls.local[0];
  const api=url+"api/worlds/"+worldId+"/";
  const streamUrl=api.replace("http:","ws:")+"gbuffer";
  const packets=[];
  let dictionary;
  const peer=new WebSocket(streamUrl);
  subscribers.push(peer);
  peer.on("message", data=>{
    const {header,pixels}=decodeLiveFrame(data);
    if(header.registry)dictionary=new Map(header.registry.map(entry=>[entry.index,entry]));
    const {boxes,skeletons}=readProxyChannels(header.channels,pixels,dictionary??new Map());
    packets.push({header,pixels,dictionary,boxes,skeletons});
  });
  await once(peer,"open");
  browser=await chromium.launch({channel:defaultCaptureBrowser,args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
  const page=await browser.newPage({viewport:{width:960,height:540}});
  page.on("pageerror",error=>console.error(error.message));
  await page.goto(url+"?capture");
  await page.evaluate(async id=>{
    const {startPreview}=await import("/preview.ts");
    window.preview=startPreview(document.querySelector("#world-view"));
    await window.preview.selectWorld(id);
  },worldId);
  assert.equal(await page.locator("#error").textContent(),"");
  process.env.WORLDSPLICE_URL=api+"agent";
  process.env.WORLDSPLICE_TOKEN=token;
  const tools=createWorldToolDefinitions(workspace,resolve("."));
  const query=async id=>(await tools.world_query.execute("proxy",{view:"proxy",id})).structuredContent;
  const inspect=await query("walker");
  assert.equal(inspect.activeRevision,initial.revision);
  assert.equal(inspect.live.entities[0].semanticClass,"human");
  assert.equal(inspect.live.entities[0].joints,2);
  assert.equal(inspect.live.entities[0].bbox,true);
  assert.deepEqual(inspect.live.diagnostics,[]);

  await page.selectOption("#channel-profile","proxy");
  await page.locator("#play").click();
  const first=await until(()=>packets.find(p=>p.header.tick<40 && p.header.registry),"initial proxy frame");
  assert.equal(first.header.format,LIVE_FORMAT);
  assert.deepEqual(first.header.channels.map(c=>c.name),["rgb","depth","whiteModel","semantic","bbox3d","skeleton3d"]);
  const walker=[...first.dictionary.values()].find(entity=>entity.id==="walker");
  const car=[...first.dictionary.values()].find(entity=>entity.id==="car");
  assert.ok(walker && car);
  const rotated=await until(()=>packets.find(p=>p.header.tick>=40 && p.header.tick<65),"turn and animation");
  const turnedBox=rotated.boxes.find(box=>box.index===car.index);
  const forward=new Vector3(0,0,1).applyQuaternion(new Quaternion().fromArray(turnedBox.rotation));
  assert.ok(forward.distanceTo(new Vector3(1,0,0))<1e-5);
  const joints=rotated.skeletons.find(pose=>pose.index===walker.index).joints;
  assert.ok(joints[1][1]-joints[0][1]>0.59,"The captured wrist follows the animated shoulder");
  const hidden=await until(()=>packets.find(p=>p.header.tick>=65 && p.header.tick<180),"walker occlusion and spawn");
  assert.equal(hidden.header.streamId,first.header.streamId);
  assert.ok(hidden.header.registryRevision>first.header.registryRevision);
  const second=[...hidden.dictionary.values()].find(entity=>entity.id==="walker-2");
  assert.equal(second.semanticClass,walker.semanticClass);
  assert.notEqual(second.index,walker.index);
  const hiddenActor=hidden.boxes.find(box=>box.index===walker.index);
  const {pixel,z}=project(hidden.header,hiddenActor.center);
  const semantic=hidden.header.channels.find(c=>c.name==="semantic");
  const depth=hidden.header.channels.find(c=>c.name==="depth");
  assert.equal(hidden.pixels.readUInt16BE(semantic.offset+pixel*2),car.index);
  const packed=hidden.pixels.readUInt16BE(depth.offset+pixel*3);
  const { near,far }=hidden.header.camera;
  assert.ok(near+packed/65535*(far-near)<z-1,"The occluding surface is nearer than the retained actor pose");

  const late=new WebSocket(streamUrl);
  subscribers.push(late);
  const [latest]=await once(late,"message",{signal:AbortSignal.timeout(10000)});
  const attached=decodeLiveFrame(latest).header;
  assert.ok(attached.baseline);
  assert.ok(attached.registry.some(entity=>entity.id==="walker-2"));
  const viewer=await browser.newPage();
  await viewer.goto(url+"gbuffer.html?world="+worldId);
  await viewer.locator("#gbuffer-connect").click();
  await viewer.locator('canvas[data-channel="proxy"]').waitFor({state:"visible"});
  assert.match(await viewer.locator("#gbuffer-frame").textContent(),/2 个框 · 1 组骨架/);
  const preview=await viewer.locator('canvas[data-channel="proxy"]').evaluate(canvas=>{
    const pixels=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
    const rgb=document.querySelector('canvas[data-channel="rgb"]').getContext("2d");
    let boxStroke=false,skeletonStroke=false;
    for(let i=0;i<pixels.length && !(boxStroke && skeletonStroke);i+=4) {
      const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
      boxStroke ||= r<160 && g>180 && b>160;
      skeletonStroke ||= r>180 && g>140 && b<150;
    }
    return {background:Array.from(pixels.slice(0,4)),rgbBackground:Array.from(rgb.getImageData(0,0,1,1).data),
      boxStroke,skeletonStroke};
  });
  assert.deepEqual(preview.background,[24,35,38,255],"The structure preview has a solid background");
  assert.notDeepEqual(preview.background,preview.rgbBackground,"The RGB canvas has its own background");
  assert.ok(preview.boxStroke && preview.skeletonStroke,"The structure preview shows both boxes and bones");
  await viewer.close();
  const removed=await until(()=>packets.find(p=>p.header.tick>=180),"despawn update");
  assert.equal(removed.header.streamId,first.header.streamId);
  assert.ok(removed.header.registryRevision>hidden.header.registryRevision);
  assert.equal(removed.dictionary.has(second.index),false);
  assert.equal((await query("walker-2")).live.count,0);

  async function select(names) {
    await page.evaluate(names=>{
      for(const input of document.querySelectorAll("#channel-options input"))input.checked=names.includes(input.value);
      document.querySelector("#channel-options").dispatchEvent(new Event("change"));
    },names);
    return until(()=>packets.find(p=>p.header.channels.map(c=>c.name).join(",")===names.join(",")),names.join(","));
  }
  const poses=await select(["bbox3d","skeleton3d"]);
  assert.equal(poses.boxes.length,2);
  assert.equal(poses.skeletons.length,1);
  const rgb=await select(["rgb"]);
  assert.equal(rgb.header.format,LIVE_FORMAT);
  assert.equal(rgb.header.registryRevision,0);
  assert.equal(rgb.header.registry,undefined);

  await page.locator("#play").click();
  const patch=(await tools.world_patch.execute("patch",{
    requestId:randomUUID(),baseRevision:inspect.activeRevision,operations:[{type:"setGravity",gravity:-50}],
  })).structuredContent;
  assert.equal(patch.activation,"failed",JSON.stringify(patch));
  const after=await query("aborted-actor");
  assert.equal(after.publishedRevision,patch.publishedRevision);
  assert.equal(after.activeRevision,inspect.activeRevision);
  assert.equal(after.live.count,0,"A failed first draw must roll back entity registration");
  console.log("Proxy stream verified: animated joints, oriented boxes, occlusion, late joins, despawn, RGB-only and rollback");
} finally {
  subscribers.forEach(peer=>peer.terminate());
  await browser?.close();
  await server.close();
}
