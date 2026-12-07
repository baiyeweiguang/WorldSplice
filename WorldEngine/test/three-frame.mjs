// Run from WorldEngine. Use the real publication, preview, Agent bridge and binary relay.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { createHash,randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { WebSocket } from "ws";
import { Matrix4, Vector3 } from "three";
import { seedGame } from "../src/cli/seed-game.ts";
import { decodeLiveFrame, LIVE_FORMAT } from "../src/live-gbuffer.ts";
import { LIVE_CHANNELS } from "../src/capture-channels.ts";
import { agentApi } from "../src/browser/build/vite-host.ts";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
import { PLANES } from "../src/gbuffer.ts";
import {localAlayaPeer} from "./helpers/alaya-peer.mjs";
import {toAlayaPixels} from "../src/renderer/alaya-encoder.mjs";
import {alayaPlanes} from "../src/renderer/alaya-session.ts";

await using temp=await mkdtempDisposable(join(tmpdir(),"three-frame-"));
const dir=join(temp.path,"worlds","falling-ball");
await mkdir(dir,{recursive:true});
const seed=JSON.parse(await readFile("examples/world-seed.json","utf8"));
seed.worldId="falling-ball";
seed.ground.size=32;
seed.camera={position:[0,2,8],target:[0,2,0],fovY:0.8,near:0.1,far:25};
seed.entities=seed.entities.filter(e=>e.id==="ball");
seed.entities[0].position=[0,3,0];
seed.entities[0].shape.diameter=1;
seed.entities[0].body.velocity=[0,0,0];
const initial=await seedGame(dir,seed);
await writeFile(join(dir,"state.json"),JSON.stringify(initial));
await writeFile(join(dir,"WORLD.md"),"# Falling ball");
const token=randomUUID();
const peerFixture=process.argv.includes("--alaya") ? await localAlayaPeer():undefined;
if(peerFixture)Object.assign(process.env,{WORLDSPLICE_RENDER_PROFILE:"alaya",ALAYA_WORLD:"falling-ball",
  ALAYA_PROMPT:"daylight",ALAYA_STREAM_URL:peerFixture.url});
const server=await createServer({root:resolve("src/browser"),configFile:false,cacheDir:join(temp.path,"vite"),
  optimizeDeps:browserDeps,
  plugins:[agentApi(join(temp.path,"WorldEngine"),()=>token,undefined,dir)],logLevel:"error",
  server:{host:"127.0.0.1",port:0,hmr:false,fs:{allow:[resolve("."),temp.path]}}});
let browser,subscriber;
try {
  await server.listen();
  const url=server.resolvedUrls.local[0], api=url+"api/worlds/falling-ball/";
  browser=await chromium.launch({channel:defaultCaptureBrowser,args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
  const page=await browser.newPage({viewport:{width:960,height:540}});
  page.on("console",m=>{if(m.type()==="error")console.error(m.text());});
  page.on("pageerror",e=>console.error(e.message));
  await page.goto(url+"?capture");
  await page.evaluate(async()=>{
    const {startPreview}=await import("/preview.ts");
    window.preview=startPreview(document.querySelector("#world-view"));
    await window.preview.selectWorld("falling-ball");
  });
  assert.equal(await page.locator("#error").textContent(),"","World session must finish loading");
  assert.equal(await page.inputValue("#channel-profile"),"alaya");
  async function call(action,body={}) {
    const res=await fetch(api+"agent/"+action,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(body)});
    const data=await res.json();assert.equal(res.ok,true,JSON.stringify(data));return data;
  }
  for(let i=0;i<200;i++) {
    const res=await fetch(api+"agent/status",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:"{}"});
    if(res.ok && (await res.json()).online)break;
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  const initialShot=await call("query",{view:"screenshot"});
  assert.equal(initialShot.frame.tick,0);
  assert.equal(initialShot.frame.state.bodies[0].position[1],3);
  await page.locator("#step").click();
  const step=await call("query",{view:"screenshot"});
  assert.equal(step.frame.tick,1);
  assert.ok(step.frame.state.bodies[0].position[1]<3);
  subscriber=new WebSocket(api.replace("http:","ws:")+"gbuffer");
  const packets=[];
  subscriber.on("message",bytes=>{
    const decoded=decodeLiveFrame(bytes);
    if(decoded.header.channels?.map(c=>c.name).join(",")===PLANES.join(",")){
      assert.equal(decoded.header.format,LIVE_FORMAT);
      decoded.pixels=alayaPlanes(decoded.header,decoded.pixels);
    }
    packets.push(decoded);
  });
  await once(subscriber,"open");
  await call("physics",{action:"play"});
  await page.waitForFunction(()=>document.querySelector("#stream-status").value.includes("推流中"));
  const shot=await call("query",{view:"screenshot"});
  assert.equal(shot.published,true);
  const header=shot.frame;
  const capture=await (await fetch(api+"renderer/capture")).json();
  assert.equal(header.width,capture.width);
  assert.equal(header.height,capture.height);
  for(let i=0;i<100 && !packets.some(p=>p.header.streamId===header.streamId && p.header.frame===header.frame);i++)
    await new Promise(resolve=>setTimeout(resolve,15));
  const packet=packets.find(p=>p.header.streamId===header.streamId && p.header.frame===header.frame);
  assert.ok(packet,"paired sample reached subscriber");
  assert.deepEqual(packet.header.camera,header.camera);
  assert.deepEqual(packet.header.projection,header.projection);
  assert.deepEqual(packet.header.state,header.state);
  assert.equal(packet.header.tick,header.tick);
  assert.equal(packet.header.roundId,header.roundId);
  const exact=await call("query",{view:"screenshot",key:{streamId:header.streamId,frame:header.frame}});
  assert.equal(exact.image,shot.image);
  assert.deepEqual(exact.frame,shot.frame);

  const viewerUrl=await page.locator("#view-stream").getAttribute("href");
  assert.equal(new URL(viewerUrl).searchParams.get("world"),"falling-ball");
  const viewer=await browser.newPage();
  const streamUrl=api.replace("http:","ws:")+"gbuffer";
  let subscriptions=0;
  viewer.on("websocket",peer=>{if(peer.url()===streamUrl)subscriptions++;});
  await viewer.goto(viewerUrl);
  await viewer.waitForFunction(()=>!document.querySelector("#gbuffer-connect").disabled);
  assert.equal(await viewer.locator("#gbuffer-world").textContent(),"falling-ball");
  assert.equal(await viewer.locator("#gbuffer-status").textContent(),"未连接");
  assert.equal(subscriptions,0,"Opening the viewer must not subscribe");
  const subscription=viewer.waitForEvent("websocket",peer=>peer.url()===streamUrl);
  const toggle=viewer.locator("#gbuffer-connect");
  await toggle.click();
  const peer=await subscription;
  assert.equal(subscriptions,1,"The viewer opens a single G-Buffer subscription");
  await viewer.locator("#gbuffer-frame").waitFor({state:"visible"});
  const probes=[[0,0],[160,90],[225,120]];
  const shown=await viewer.evaluate(points=>({
    frame:Number(document.querySelector("#gbuffer-frame").textContent.match(/^Frame (\d+)/)[1]),
    planes:[...document.querySelectorAll("#gbuffer-planes canvas")].map(canvas=>
      points.map(([x,y])=>[...canvas.getContext("2d").getImageData(x,y,1,1).data])),
  }),probes);
  const source=packets.find(p=>p.header.streamId===header.streamId && p.header.frame===shown.frame);
  assert.ok(source,"Viewer exposes the frame number of a published packet");
  const {width:frameWidth,height:frameHeight}=source.header;
  assert.deepEqual(shown.planes,PLANES.map((plane,index)=>probes.map(([x,y])=>{
    const i=3*(index*frameWidth*frameHeight+y*frameWidth+x);
    const [r,g,b]=source.pixels.subarray(i,i+3);
    if(plane!=="depth")return [r,g,b,255];
    const gray=b===0 ? 0 : 255-Math.round((r*256+g)/257);
    return [gray,gray,gray,255];
  })));
  const closed=peer.waitForEvent("close");
  await toggle.click();
  await closed;
  assert.equal(await viewer.locator("#gbuffer-status").textContent(),"已断开");
  await viewer.close();

  const offline=await browser.newPage();
  await offline.goto(url+"?capture");
  await offline.waitForFunction(()=>!!window.worldCapture);
  await offline.evaluate(({world,width,height})=>window.worldCapture.initialize(world,{width,height}),
    {world:initial,width:capture.width,height:capture.height});
  const counterpart=await offline.evaluate(tick=>window.worldCapture.next(tick),header.tick);
  assert.deepEqual(counterpart.state,header.state);
  assert.deepEqual(Buffer.from(counterpart.bytes,"base64"),Buffer.from(packet.pixels));
  if(!peerFixture){
    const gameFrame=page.frames().find(f=>f.parentFrame());
    await gameFrame.evaluate(()=>{
      const canvas=document.querySelector("canvas");
      window.canvasResizes=[];
      new MutationObserver(records=>window.canvasResizes.push(...records.map(r=>r.attributeName)))
        .observe(canvas,{attributes:true,attributeFilter:["width","height"]});
    });
    await page.selectOption("#channel-profile","alaya");
    assert.equal(await page.locator("#channel-options input:checked").count(),5);
    await page.check('#channel-options input[value="semantic"]');
    assert.equal(await page.inputValue("#channel-profile"),"custom");
    assert.equal(await page.locator("#channel-options input:checked").count(),6);
    await page.selectOption("#channel-profile","all");
    assert.equal(await page.locator("#channel-options input:checked").count(),LIVE_CHANNELS.length);
    await page.selectOption("#channel-profile","custom");
    await page.check('#channel-options input[value="rgb"]');
    for(const name of PLANES) await page.uncheck('#channel-options input[value="'+name+'"]');
    let sample;
    for(let i=0;i<150 && !sample;i++){
      sample=packets.find(p=>p.header.channels?.map(c=>c.name).join(",")==="rgb,semantic" && p.header.baseline);
      if(!sample)await new Promise(r=>setTimeout(r,40));
    }
    assert.ok(sample);
    assert.deepEqual(sample.header.channels.map(c=>c.name),["rgb","semantic"]);
    const same=await offline.evaluate(delta=>window.worldCapture.named(delta,["rgb","semantic"]),sample.header.tick-header.tick);
    for(const c of sample.header.channels)
      assert.deepEqual(Buffer.from(same.channels[c.name],"base64"),Buffer.from(sample.pixels.subarray(c.offset,c.offset+c.byteLength)));
    assert.deepEqual(sample.header.registry.map(({id})=>id),same.semanticGroups);
    await page.selectOption("#channel-profile","dlss5-input");
    let moving;
    for(let i=0;i<150 && !moving;i++){
      moving=packets.find(p=>typeof p.header.referenceTick==="number" &&
        p.header.channels?.map(c=>c.name).join(",")==="rgb,whiteModel,motion");
      if(!moving)await new Promise(r=>setTimeout(r,40));
    }
    assert.ok(moving,"two published motion samples");
    const h=moving.header, ref=packets.find(p=>p.header.streamId===h.streamId && p.header.frame===h.referenceFrame);
    assert.equal(ref.header.tick,h.referenceTick);
    const names=h.channels.map(c=>c.name);
    assert.deepEqual(names,["rgb","whiteModel","motion"]);
    assert.deepEqual(await gameFrame.evaluate(()=>window.canvasResizes),[],"capture must preserve the visible drawing buffer size");
    await offline.evaluate(({delta,names})=>window.worldCapture.named(delta,names),{delta:h.referenceTick-sample.header.tick,names});
    const paired=await offline.evaluate(({delta,names})=>window.worldCapture.named(delta,names),{delta:h.tick-h.referenceTick,names});
    assert.equal(paired.referenceTick,h.referenceTick);
    for(const c of h.channels)assert.deepEqual(Buffer.from(paired.channels[c.name],"base64"),
      Buffer.from(moving.pixels.subarray(c.offset,c.offset+c.byteLength)),c.name);
    await page.selectOption("#channel-profile","alaya");
  }
  await offline.close();
  const body=header.state.bodies[0];
  const point=new Vector3(...body.position).applyMatrix4(new Matrix4().fromArray(header.projection.view))
    .applyMatrix4(new Matrix4().fromArray(header.projection.projection));
  const x=Math.floor((point.x+1)*header.width/2), y=Math.floor((1-point.y)*header.height/2);
  const index=(y*header.width+x)*3, stride=header.width*header.height*3;
  const pixels=packet.pixels;
  assert.equal(pixels.length,stride*5);
  assert.ok(pixels[index]>240 && pixels[index+1]>100 && pixels[index+1]<150,"ball albedo at projected physics position");
  assert.equal(pixels[stride+index+2],255);
  const depth=0.1+(pixels[stride+index]*256+pixels[stride+index+1])/65535*(25-0.1);
  assert.ok(depth>7.4 && depth<7.7,"linear depth is the front surface");
  assert.ok(pixels[3*stride+index+2]>240,"world normal faces the camera");
  assert.equal(pixels[2*stride+index],Math.round(0.13*255));
  assert.equal(pixels[4*stride+index],Math.round(0.31*255));
  const rgb=await page.evaluate(async({data,u,v})=>{
    const img=new Image();img.src="data:image/jpeg;base64,"+data;await img.decode();
    const c=document.createElement("canvas");c.width=img.width;c.height=img.height;
    const ctx=c.getContext("2d");ctx.drawImage(img,0,0);
    return [...ctx.getImageData(Math.floor(u*c.width),Math.floor(v*c.height),1,1).data];
  },{data:shot.image,u:(x+0.5)/header.width,v:(y+0.5)/header.height});
  assert.ok(rgb[0]>210 && rgb[0]>rgb[1]+65,"RGB shows the ball at the same projected coordinate");
  if(peerFixture){
    for(let i=0;i<300 && peerFixture.frames.length<29;i++)await new Promise(r=>setTimeout(r,50));
    const status=await (await fetch(api+"renderer/status")).json();
    assert.equal(peerFixture.frames.length,29,JSON.stringify(status));
    for(const {source,id,digest} of peerFixture.frames){
      const original=packets.find(p=>p.header.frame===id && p.header.streamId===source);
      assert.ok(original,"missing local source frame "+id);
      assert.equal(createHash("sha256").update(toAlayaPixels(Uint8Array.from(original.pixels))).digest("hex"),digest);
    }
    console.log("832x448 browser -> relay -> LZ4 loopback: matched 29 frame hashes",status);
  }
  // Wait for the real Rapier sphere to settle before exercising hosted player input.
  let settled;
  for(let i=0;i<150;i++) {
    settled=packets.at(-1)?.header;
    if(settled?.tick>=150 && Math.abs(settled.state.bodies[0].position[1]-0.5)<0.02)break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(Math.abs(settled.state.bodies[0].position[1]-0.5)<0.02,"sphere settles on its collision radius");
  await page.locator("#enter-game").click();
  const help=page.locator("#world-cursor-help");
  await help.waitFor({state:"visible"});
  assert.match(await help.textContent(),/锁定后，按 ~ 键释放/);
  await page.locator(".world-game-input").click();
  await page.waitForFunction(()=>document.pointerLockElement?.className==="world-game-input");
  await page.keyboard.down("w");
  const startZ=seed.camera.position[2];
  for(let i=0;i<100 && !(packets.at(-1)?.header.state.player?.position[2]<startZ-0.2);i++)
    await new Promise(resolve=>setTimeout(resolve,40));
  await page.keyboard.up("w");
  assert.ok(packets.at(-1).header.state.player.position[2]<startZ-0.2,"W input moves the physical player forward");
  for(let i=0;i<100 && !(packets.at(-1)?.header.state.player?.position[1]<=0.90);i++)
    await new Promise(resolve=>setTimeout(resolve,40));
  const launchTick=packets.at(-1).header.tick;
  await page.keyboard.press("Space");
  for(let i=0;i<100 && !packets.some(p=>p.header.tick>launchTick && p.header.state.player?.position[1]>1.5);i++)
    await new Promise(resolve=>setTimeout(resolve,40));
  assert.ok(packets.some(p=>p.header.tick>launchTick && p.header.state.player?.position[1]>1.5),"fixed-step jump clears the ground: "+JSON.stringify(packets.filter(p=>p.header.tick>=launchTick).map(p=>[p.header.tick,p.header.state.player?.position[1],p.header.state.game?.vertical]).slice(-25)));
  const paused=await call("physics",{action:"pause"});
  const inspection=await call("query",{view:"camera",camera:{position:[6,3,0],target:[0,1,0]}});
  assert.equal(inspection.frame.tick,paused.tick);
  assert.deepEqual(inspection.frame.camera.position,[6,3,0]);
  assert.equal(inspection.published,false);
  const restarted=await call("restart");
  assert.notEqual(restarted.roundId,header.roundId);
  console.log("Rapier physics and controls, paired RGB and G-Buffer, opt-in stream viewer, Agent/WS identity, pause, inspect and restart passed.");
} finally {
  subscriber?.terminate();await browser?.close();await server.close();await peerFixture?.close();
}
