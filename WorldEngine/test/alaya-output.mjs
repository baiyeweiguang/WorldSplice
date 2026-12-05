import assert from "node:assert/strict";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {randomUUID} from "node:crypto";
import {WebSocketServer} from "ws";
import lz4 from "lz4js";
import {AlayaSession} from "../src/renderer/alaya-session.ts";
import {loadRenderProfile,sampleSlot} from "../src/renderer/render-profile.ts";
import {PLANES} from "../src/gbuffer.ts";
import {liveChannelLayout} from "../src/capture-channels.ts";

assert.deepEqual(loadRenderProfile({}),{capture:{width:320,height:180,fps:15},output:{kind:"preview"}});
assert.throws(()=>loadRenderProfile({WORLDSPLICE_RENDER_PROFILE:"alaya"}));
assert.throws(()=>loadRenderProfile({WORLDSPLICE_CAPTURE_WIDTH:"4096",WORLDSPLICE_CAPTURE_HEIGHT:"4096"}));
assert.throws(()=>loadRenderProfile({WORLDSPLICE_CAPTURE_FPS:"61"}));
const ticks=Array.from({length:60},(_,i)=>i).filter(i=>i===0||sampleSlot(i,24)>sampleSlot(i-1,24));
assert.equal(ticks.length,24);
assert.deepEqual(ticks.slice(0,5),[0,3,5,8,10]);

const server=new WebSocketServer({host:"127.0.0.1",port:0,perMessageDeflate:false});
await once(server,"listening");
const url="ws://127.0.0.1:"+server.address().port+"/v1/stream";
const {output,capture}=loadRenderProfile({WORLDSPLICE_RENDER_PROFILE:"alaya",ALAYA_WORLD:"test",
  ALAYA_STREAM_URL:url,ALAYA_PROMPT:"daylight",WORLDSPLICE_CAPTURE_WIDTH:"2",WORLDSPLICE_CAPTURE_HEIGHT:"1"});
const session=new AlayaSession({...output,capture});
const until=async check=>{
  for(let i=0;i<1000;i++){if(check())return;await delay(5);}
  throw Error("Timed out: "+JSON.stringify(session.status));
};
let inbox=[],peer,streamId=randomUUID(),sequence=0;
server.on("connection",socket=>{
  peer=socket;
  socket.on("message",(data,binary)=>inbox.push(binary?data:JSON.parse(data.toString())));
});
const next=async()=>{await until(()=>inbox.length);return inbox.shift();};
const json=msg=>peer.send(JSON.stringify({jsonrpc:"2.0",...msg}));
const offer=i=>{
  const pixels=Uint8Array.of(i,1,2,0,0,0, 128,128,255,255,255,0, 9,0, 250,20,3,0,0,0, 23,255);
  session.offer({...capture,channels:liveChannelLayout(PLANES,capture),frame:i,tick:i*5,tickRate:60,streamId},pixels);
  assert.equal(pixels[11],0,"The worker must not mutate local preview pixels");
};
const connect=async()=>{
  const open=await next();
  assert.equal(open.method,"session.open");
  assert.deepEqual(open.params,{source_session_id:streamId,prompt:"daylight",width:2,height:1,latent_window:4});
  json({id:open.id,result:{session_id:"gpu",epoch:"1"}});
  await until(()=>session.status.state==="connected");
};
const window=async(last,limit=0)=>{
  const id="window-"+(++sequence);
  json({id,method:"window.get",params:{session_id:"gpu",epoch:"1",request_id:id,window_id:String(sequence),
    phase:last?"resumed":"initial",count:last?16:13,after_frame_id:last?.frame_id??null,
    after_timestamp_ns:last?.timestamp_ns??null,sampling:"latest-uniform",max_span_ms:limit,
    width:2,height:1,format:"uint8[5,1,2,3]",compression:"lz4-frame"}});
  const meta=await next();assert.equal(meta.id,id);
  if(meta.error)return meta.error.code;
  assert.deepEqual(meta.result.modalities,PLANES);
  assert.equal(meta.result.source_session_id,streamId);
  for(const f of meta.result.frames){
    const wire=await next();
    assert.ok(Buffer.isBuffer(wire));assert.equal(wire.length,f.payload_bytes);
    assert.deepEqual([...wire.subarray(0,4)],[4,34,77,24]);
    assert.deepEqual([...lz4.decompress(wire)],[Number(f.frame_id),1,2,0,0,0,128,128,128,255,255,255,
      9,9,9,0,0,0,250,20,3,127,127,0,23,23,23,0,0,0]);
    assert.equal(f.timestamp_ns,String(BigInt(f.frame_id)*5n*1000000000n/60n));
  }
  return meta.result.frames;
};
async function fill(start,end){
  for(let i=start;i<=end;i++){
    const encoded=session.status.encodedFrames;
    offer(i);await until(()=>session.status.encodedFrames>encoded);
  }
}
try{
  offer(0);await connect();assert.equal(await window(),-32004);
  await until(()=>session.status.encodedFrames===1);
  await fill(1,12);
  const first=await window();
  await fill(13,28);
  const second=await window(first.at(-1));
  assert.deepEqual([...first,...second].map(f=>Number(f.frame_id)),Array.from({length:29},(_,i)=>i));
  offer(28);assert.equal(session.status.receivedFrames,29);
  await fill(29,55);
  const sampled=await window(second.at(-1));
  assert.deepEqual(sampled.map(f=>Number(f.frame_id)),Array.from({length:16},(_,i)=>29+Math.round(i*26/15)));
  for(let i=56;i<100;i++)offer(i);
  assert.ok(session.status.compressionDropped>0);
  assert.ok(session.status.cachedFrames<=32);
  peer.terminate();await until(()=>session.status.state==="retrying");
  await delay(2050);offer(100);await connect();assert.equal(await window(),-32004);
  streamId=randomUUID();offer(0);await connect();assert.equal(await window(),-32004);
  const updated=session.updatePrompt("night");
  const change=await next();
  assert.deepEqual(change.params,{session_id:"gpu",prompt:"night"});
  json({id:change.id,result:{session_id:"gpu",epoch:"2",reset:"initial"}});
  assert.equal(await updated,"2");assert.equal(session.status.cachedFrames,0);
  console.log("Alaya localhost: 13+16 frames byte-exact; sampling, overload, reconnect and source rotation passed");
}finally{
  session.close();
  for(const socket of server.clients)socket.terminate();
  await new Promise(r=>server.close(r));
}
