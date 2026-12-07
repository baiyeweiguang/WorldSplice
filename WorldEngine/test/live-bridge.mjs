import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";
import { createWorldToolDefinitions } from "../../WorldAgent/pi/packages/coding-agent/dist/core/tools/world-state.js";
import { agentApi } from "../src/browser/build/vite-host.ts";
import { decodeLiveFrame } from "../src/live-gbuffer.ts";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
import { seedGame } from "../src/cli/seed-game.ts";
import { buildWorldModules } from "../src/world/module-build.ts";
import { WorldPublisher } from "../src/world/publisher.ts";
import { revisionFile } from "../src/world/revisions.ts";

await using temp=await mkdtempDisposable(join(tmpdir(),"worldsplice-activation-"));
const project=temp.path,worldId="patch-preview";
const workspace=join(project,"worlds",worldId);
const token = randomUUID();
const seed=JSON.parse(await readFile("examples/world-seed.json","utf8"));
seed.worldId=worldId;
seed.ground.size=120;
seed.camera={position:[0,1.5,10],target:[0,1.1,0],fovY:0.9,near:0.1,far:90};
seed.entities=[{id:"cabin",position:[0,0,0],shape:{type:"box",size:[3,3,2]},
  material:{albedo:[0.8,0.4,0.1],metallic:0,roughness:1},body:{type:"static"}}];
const initial=await seedGame(workspace,seed);
await mkdir(join(workspace,"game","behaviors"));
await mkdir(join(workspace,"game","modules"));
await writeFile(join(workspace,"game","behaviors","player.ts"),`
import {defineBehavior} from "@worldsplice/sdk";
export default defineBehavior({id:"jumper",stateVersion:1,initialState:{jumps:0},
  onAction(ctx,event){if(event.action==="jump" && event.phase==="pressed")ctx.state.jumps=Number(ctx.state.jumps)+1;}
});`);
await writeFile(join(workspace,"game","modules","player.ts"),`
import {defineWorldModule} from "@worldsplice/sdk";
export default defineWorldModule({id:"player-rules",build(ctx){ctx.player({behavior:"jumper"});}});`);
const world=await buildWorldModules(workspace,initial,["game/behaviors/player.ts","game/modules/player.ts"]);
const publisher = new WorldPublisher(workspace, join(project, "harness-data/worlds", worldId, "patches"));
await publisher.initialize(async () => world);
await writeFile(join(workspace,"WORLD.md"),"# Online revision fixture");
const server = await createServer({configFile:false,root:resolve("src/browser"),cacheDir:join(project,"vite"),
  plugins:[agentApi(join(project,"WorldEngine"),()=>token,undefined,workspace)],optimizeDeps:browserDeps,logLevel:"error",
  server:{host:"127.0.0.1",port:0,fs:{allow:[resolve("."),project]},hmr:false}});
await server.listen();
const url = server.resolvedUrls.local[0];
const api=url+"api/worlds/"+worldId+"/";
let subscriber,browser;
try {
  browser=await chromium.launch({channel:defaultCaptureBrowser,args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
  const page=await browser.newPage();
  page.on("pageerror",e=>console.error(e.message));
  let publishers=0;
  page.on("websocket",wire=>{if(wire.url().endsWith("/gbuffer/publish"))publishers++;});
  await page.goto(url+"?capture=1");
  await page.evaluate(async id=>{
    const {startPreview}=await import("/preview.ts");
    const {WorldSession}=await import("/world-session.ts");
    const {GameView}=await import("/game-view.ts");
    const commands=window.activationTrace=[];
    for(const method of ["control","commitRevision","restore"]){
      const call=GameView.prototype[method];
      GameView.prototype[method]=function(...args){
        if(method==="control" && args[0].type!=="save")return call.apply(this,args);
        const at=performance.now();
        return call.apply(this,args).finally(()=>commands.push({method,at,ms:Math.round(performance.now()-at)}));
      };
    }
    const advance=WorldSession.prototype.advance, trace=window.tickTrace=[];
    WorldSession.prototype.advance=function(count){
      const previous=this.targetTick,revision=this.world.revision;
      const work=advance.call(this,count),tick=this.targetTick;
      if(tick>previous)void work.then(()=>trace.push({revision,tick,at:performance.now()}),()=>{});
      return work;
    };
    window.preview=startPreview(document.querySelector("#world-view"));
    await window.preview.selectWorld(id);
  },worldId);
  assert.equal(await page.locator("#error").textContent(),"");
  await page.locator("#enter-game").click();
  await page.waitForFunction(()=>document.querySelector("#stream-status").value.includes("推流中"));
  subscriber=new WebSocket(api.replace("http:","ws:")+"gbuffer");
  const packets=[];
  subscriber.on("message",bytes=>packets.push(decodeLiveFrame(bytes)));
  await once(subscriber,"open");
  async function call(endpoint, input={}) {
    const res=await fetch(api+"agent/"+endpoint,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(input)});
    const result=await res.json();if(!res.ok)throw new Error(result.error);return result;
  }
  async function revisionFrame(revision) {
    for(let n=0;n<100;n++){
      const packet=packets.find(packet=>packet.header.worldRevision===revision);
      if(packet)return packet;
      await page.waitForTimeout(30);
    }
    assert.fail("No streamed frame for revision "+revision);
  }
  async function waitForLock(locked) {
    await page.waitForFunction(locked=>Boolean(document.pointerLockElement)===locked,locked);
  }
  async function waitForLive(predicate) {
    for(let i=0;i<60;i++){
      const {live}=await call("query");
      if(predicate(live))return live;
      await page.waitForTimeout(25);
    }
    assert.fail("The expected live input did not reach the simulation");
  }
  const input=page.locator(".world-game-input");
  const mouse=await page.context().newCDPSession(page);
  let mouseX=400;
  async function look() {
    mouseX=mouseX>=650?360:mouseX+24;
    await mouse.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:mouseX,y:220});
  }
  process.env.WORLDSPLICE_URL=api+"agent";
  process.env.WORLDSPLICE_TOKEN = token;
  const tools = createWorldToolDefinitions(workspace, resolve("."));
  const start = (await tools.world_query.execute("query", {})).structuredContent;
  const ops=(id,baseRevision,operations)=>({requestId:id,baseRevision,operations});
  const originalFrame=await revisionFrame(start.revision);
  await input.click();await waitForLock(true);
  const pinnedInput=await input.elementHandle(),originalView=page.frame({url:"about:srcdoc"});
  await page.keyboard.down("w");
  const material=ops("material",start.revision,[{type:"setGround",ground:{material:{albedo:[0,1,0]}}}]);
  const beforeMaterial=(await call("query")).live;
  const materialResult=call("patch",material);
  await look();await look();
  const colored=await materialResult;
  assert.equal(colored.activation,"in-place",JSON.stringify(colored));
  await waitForLock(true);
  assert.equal(page.frame({url:"about:srcdoc"}),originalView);
  await page.waitForFunction(tick=>Number(document.querySelector("#clock").value.match(/\d+/)?.[0])>tick+2,beforeMaterial.tick);
  const afterMaterial=await waitForLive(live=>live.game.yaw!==beforeMaterial.game.yaw);
  assert.notDeepEqual(afterMaterial.player,beforeMaterial.player);
  assert.notEqual(afterMaterial.game.yaw,beforeMaterial.game.yaw);
  const newFrame=await revisionFrame(colored.revision);
  assert.notEqual(newFrame.header.streamId,originalFrame.header.streamId);
  assert.equal(newFrame.header.roundId,originalFrame.header.roundId);
  assert.equal(newFrame.header.baseline.revision,colored.revision);
  assert.equal(publishers,1,"A revision preserves the G-Buffer WebSocket");
  const albedo=newFrame.header.channels.find(c=>c.name==="albedo");
  const albedoPixels=newFrame.pixels.subarray(albedo.offset,albedo.offset+albedo.byteLength);
  assert.ok(albedoPixels.some((value,index)=>index%3===1 && value===255 &&
    albedoPixels[index-1]===0 && albedoPixels[index+1]===0),"The revised ground appears in the albedo plane");
  const matchingShot=await call("query",{view:"screenshot",key:{streamId:newFrame.header.streamId,frame:newFrame.header.frame}});
  assert.ok((await decodePictures([matchingShot.image]))[0].green,"The same RGB frame shows the revised ground");

  const client=join(workspace,"game","client.ts");
  const code=await readFile(client,"utf8"),changed=code.replace("eye.y+=0.63","eye.y+=0.65");
  assert.notEqual(code,changed);
  await writeFile(client,changed);
  const seen=Promise.withResolvers(),continueLoad=Promise.withResolvers();
  const library=/\/assets\/library@/;
  const hold=async route=>{seen.resolve();await continueLoad.promise;await route.continue();};
  await page.route(library,hold);
  const progress=await call("query");
  const replacement=call("patch",{requestId:"new-client",baseRevision:colored.revision,modules:["game/client.ts"]});
  let replaced;
  try {
    await Promise.race([seen.promise,replacement.then(result=>{assert.fail("Replacement did not load: "+JSON.stringify(result));})]);
    await look();await page.keyboard.press("Space");await look();
    await page.waitForFunction(tick=>Number(document.querySelector("#clock").value.match(/\d+/)?.[0])>tick+4,progress.live.tick);
    const during=await call("query");
    assert.equal(during.activeRevision,colored.revision);
    assert.ok(during.live.tick>progress.live.tick);
    assert.notDeepEqual(during.live.player,progress.live.player);
    await waitForLock(true);
  } finally {
    continueLoad.resolve();
    try{replaced=await replacement;}finally{await page.unroute(library,hold);}
  }
  assert.equal(replaced.activation,"replacement",JSON.stringify(replaced));
  await waitForLock(true);
  assert.ok(originalView.isDetached());
  assert.equal(await pinnedInput.evaluate(element=>element===document.pointerLockElement),true);
  const first=(await call("query")).live;
  await look();await look();
  await page.waitForFunction(tick=>Number(document.querySelector("#clock").value.match(/\d+/)?.[0])>tick+3,first.tick);
  await look();
  const moving=await waitForLive(live=>live.game.yaw!==first.game.yaw);
  assert.equal(moving.roundId,beforeMaterial.roundId);
  assert.notDeepEqual(moving.player,first.player);
  assert.notEqual(moving.game.yaw,first.game.yaw);
  assert.equal(moving.state.progress.player.data.jumps,1);
  await page.keyboard.up("w");
  await page.waitForFunction(tick=>Number(document.querySelector("#clock").value.match(/\d+/)?.[0])>tick+3,moving.tick);
  const released=await waitForLive(live=>live.game.keys.forward===false);
  assert.equal(released.game.keys.forward,false);
  await page.keyboard.press("Backquote");
  await waitForLock(false);
  const replacementFrame=await revisionFrame(replaced.revision);
  assert.equal(replacementFrame.header.baseline.revision,replaced.revision);
  assert.equal(replacementFrame.header.roundId,originalFrame.header.roundId);
  assert.equal(publishers,1);
  const gaps=await page.evaluate(revisions=>revisions.map(revision=>{
    const first=window.tickTrace.findIndex(frame=>frame.revision===revision);
    return first>0?Math.round(window.tickTrace[first].at-window.tickTrace[first-1].at):null;
  }),[colored.revision,replaced.revision]);
  const handoff=await page.evaluate(()=>window.activationTrace);

  await writeFile(client,changed.replace("simulation.restore(checkpointWorld(baseline,checkpoint,tick));",
    'throw Error("incompatible test checkpoint");'));
  const failed=await call("patch",{requestId:"incompatible",baseRevision:replaced.revision,modules:["game/client.ts"]});
  assert.equal(failed.activation,"failed");
  assert.equal(failed.publishedRevision,replaced.revision+1);
  assert.equal(failed.activeRevision,replaced.revision);
  assert.match(failed.error,/incompatible test checkpoint/);
  const failedQuery=await call("query");
  assert.equal(failedQuery.activation,"failed");
  assert.match(failedQuery.error,/incompatible test checkpoint/);
  const recovered=await call("patch",{requestId:"recover",baseRevision:failed.publishedRevision,action:"undo"});
  assert.equal(recovered.activeRevision,recovered.revision);
  await waitForLock(false);
  assert.match(await page.locator("#world-cursor-help").textContent(),/点击游戏画面继续控制/);
  await input.click();await waitForLock(true);
  await page.keyboard.press("Backquote");await waitForLock(false);

  const move=ops("move",recovered.revision,[{type:"update",id:"cabin",changes:{position:[4,0,0],
    proxy:{semanticClass:"building_structure",bbox:{center:[0,0,0],halfSize:[1.5,1.5,1]}}}}]);
  const moved=(await tools.world_patch.execute("move",move)).structuredContent;
  assert.equal(moved.status,"committed");assert.deepEqual(await call("patch",move),moved);
  const cabin=(await tools.world_query.execute("cabin",{view:"proxy",id:"cabin"})).structuredContent;
  assert.equal(cabin.activeRevision,moved.revision);
  assert.equal(cabin.live.entities[0].semanticClass,"building_structure");
  assert.equal(cabin.live.entities[0].bbox,true);
  await assert.rejects(call("patch",{...move,requestId:"conflict"}),/Revision conflict/);
  await assert.rejects(call("patch",ops("broken",moved.revision,[{type:"update",id:"cabin",changes:{assetId:"missing"}}])));
  const undo=await call("patch",{requestId:"undo",baseRevision:moved.revision,action:"undo"});
  assert.equal(undo.activation,"in-place",JSON.stringify(undo));
  const entities=await call("query",{view:"entities",id:"cabin"});
  assert.deepEqual(entities.entities[0].position,[0,0,0]);
  const redo=await call("patch",{requestId:"redo",baseRevision:undo.revision,action:"redo"});
  assert.equal(redo.status,"committed");
  assert.deepEqual((await publisher.current()).entities[0].position,[4,0,0]);
  assert.equal((await revisionFrame(redo.revision)).header.baseline.revision,redo.revision);
  const newHouse=await call("patch",ops("add-house",redo.revision,[{type:"add",entity:{...seed.entities[0],id:"second",position:[-4,0,0],
    collisionBoxes:[{center:[0,0,0],size:[3,3,2]}]}}]));
  assert.equal(newHouse.activation,"in-place");
  assert.equal((await call("query",{view:"entities",id:"second"})).entities[0].collisionBoxes.length,1);
  const removed=await call("patch",ops("remove-house",newHouse.revision,[{type:"remove",id:"second"}]));
  assert.equal(removed.activation,"in-place",JSON.stringify(removed));
  assert.ok((await call("query",{view:"screenshot"})).image.length>128);

  const paused=await call("physics",{action:"pause"});
  const beforePictures=await waitForLive(live=>!live.playing && live.tick===paused.tick);
  const playerView = await tools.world_player_view.execute("player-picture", {});
  const overview = await tools.world_camera_view.execute("overhead-picture", { position: [4, 12, 0], target: [4, 0, 0] });
  const sky = await tools.world_camera_view.execute("sky-picture", { position: [4, 12, 0], target: [4, 24, 0] });
  const afterPictures = (await call("query")).live;
  assert.deepEqual({ ...afterPictures, rendering: undefined }, { ...beforePictures, rendering: undefined });
  const pictures = [playerView, overview, sky].map(({ content }) => {
    const image = content.find(block => block.type === "image");
    assert.equal(image?.mimeType, "image/jpeg");
    return image.data;
  });
  assert.notEqual(pictures[0], pictures[1]);
  async function decodePictures(pictures) {
    return page.evaluate(async data => Promise.all(data.map(async imageData => {
      const image = new Image();
      image.src = "data:image/jpeg;base64," + imageData;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      return {width:image.width,height:image.height,variation:pixels.some((value,i)=>value!==pixels[i%4]),
        green:pixels.some((value,i)=>i%4===1 && value>200 && pixels[i-1]<15 && pixels[i+1]<15)};
    })), pictures);
  }
  const [playerPixels, groundPixels, skyPixels] = await decodePictures(pictures);
  assert.ok(playerPixels.variation, "The current viewport contains geometry");
  assert.deepEqual([groundPixels.width, groundPixels.height], [640, 360]);
  assert.ok(groundPixels.variation, "The overhead camera sees the cabin and terrain");
  assert.equal(skyPixels.variation, false, "The upward camera sees only the clear color");
  await assert.rejects(tools.world_camera_view.execute("invalid-camera", { position: [4, 12, 0], target: [4, 12, 0] }), /look direction/);

  const authored = await call("query");
  const { structuredContent: settings } = await tools.world_patch.execute("change-world-settings", ops("settings", authored.revision, [
    { type: "setGround", ground: { size: 40, material: { roughness: 0.5 } } },
    { type: "setCamera", camera: { far: 80 } },
    { type: "setGravity", gravity: -8 },
  ]));
  assert.equal(settings.status, "committed");
  const afterSettings = await call("query");
  const oldContextId = afterSettings.live.rendering.contextId;
  assert.deepEqual(afterSettings.ground, { size: 40, material: { ...authored.ground.material, roughness: 0.5 } });
  assert.deepEqual(afterSettings.camera, { ...authored.camera, far: 80 });
  assert.equal(afterSettings.gravity, -8);
  await assert.rejects(call("patch", ops("invalid-camera-settings", settings.revision, [
    { type: "setGround", ground: { size: 20 } }, { type: "setCamera", camera: { near: 100 } },
  ])), /far must exceed near/);
  const saved = await readFile(revisionFile(workspace), "utf8");

  const oldFrame=page.frame({url:"about:srcdoc"});
  const oldCanvas=oldFrame.locator("body > canvas");
  await oldCanvas.evaluate(canvas=>canvas.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
  await assert.rejects(call("query",{view:"camera",camera:{position:[4,12,0],target:[4,0,0]}}),/WebGL context lost/);
  await assert.rejects(call("reset", { reason: "Recover the context", approved: true }));

  const dialog = page.getByRole("dialog", { name: "允许 Agent 重置世界？" });
  const denied = tools.world_reset.execute("reset-denied", { reason: "Recover the lost WebGL context" });
  await dialog.waitFor({ state: "visible" });
  assert.ok(await oldCanvas.evaluate(canvas => canvas.isConnected));
  await dialog.getByRole("button", { name: "拒绝", exact: true }).click();
  assert.equal((await denied).structuredContent.status, "declined");
  assert.equal(await oldCanvas.evaluate(canvas=>canvas.getContext("webgl2").isContextLost()),true);

  const controller = new AbortController();
  const aborted = assert.rejects(tools.world_reset.execute("reset-aborted", { reason: "Recover the context" }, controller.signal));
  await dialog.waitFor({ state: "visible" });
  controller.abort();
  await aborted;
  await dialog.waitFor({ state: "hidden" });

  const approved = tools.world_reset.execute("reset-approved", { reason: "Recover the lost WebGL context" });
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "批准重置", exact: true }).click();
  const { rendering, ...resetReceipt } = (await approved).structuredContent;
  assert.deepEqual(resetReceipt, { status: "reset", worldId, revision: settings.revision });
  assert.notEqual(rendering.contextId, oldContextId);
  assert.equal(rendering.firstFrame, "visible");
  assert.ok(rendering.viewportDrawCalls > 0);
  assert.ok(oldFrame.isDetached());
  assert.equal((await call("query")).live.rendering.status, "ready");
  assert.equal(await readFile(revisionFile(workspace), "utf8"), saved);
  await assert.rejects(readFile(join(workspace, "state.json")), { code: "ENOENT" });
  assert.equal((await call("query", { view: "patch", id: settings.patchId })).status, "committed");
  const restored = await tools.world_player_view.execute("restored-frame", {});
  assert.ok((await decodePictures([restored.content[0].data]))[0].variation);
  await mouse.detach();
  for(let i=1;i<packets.length;i++)assert.ok(packets[i].header.worldRevision>=packets[i-1].header.worldRevision);
  console.log({inPlace:colored.revision,replacement:replaced.revision,failed:failed.publishedRevision,
    tickGapMs:{inPlace:gaps[0],replacement:gaps[1]},handoff,frames:packets.length,continuousPointerLock:true,approvedReset:"verified"});
} finally {
  subscriber?.terminate();await browser?.close();await server.close();
}
