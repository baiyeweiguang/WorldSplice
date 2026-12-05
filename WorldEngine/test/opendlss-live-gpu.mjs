// Opt-in against an idle dark-souls publisher slot and an already running GPU node.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {WebSocket} from 'ws';
import {liveChannelLayout} from '../src/capture-channels.ts';
import {decodeLiveFrame,encodeLiveFrame,LIVE_FORMAT} from '../src/live-gbuffer.ts';

if(!process.argv.includes('--gpu'))process.exit(0);
const source=new URL(process.env.DLSS_SOURCE_URL??'ws://127.0.0.1:5176/api/worlds/dark-souls/gbuffer');
const result=new URL(process.env.DLSS_OUTPUT_URL??'ws://127.0.0.1:19359/rgb');
const status=async()=>await (await fetch('http://'+result.host+'/status')).json();
const root=resolve('../worlds/dark-souls/output');
const cap=join(root,'dlssnr-live-1795695869338/camera/capture');
// The saved fixture supplies camera and world identity for a fresh live packet.
const fixture=gunzipSync(await readFile(join(root,'alaya-all-1795698789921/capture/baseline.packet.gz')));
const base=JSON.parse(fixture.subarray(4,4+fixture.readUInt32LE(0)));
const meta=JSON.parse(await readFile(join(cap,'manifest.json'),'utf8'));
const referenceHashes=new Map([
  [0,'910b0f3c85a970b60b5f31fea4629a2a48789086a3a8d7f881e3bd60767d1647'],
  [1,'28e5b164c7d4f65a3a696a443934923cebd3b8fad885ebdfd1329d40eda63c00'],
  [59,'84639b6d601fd3f6da10022c7efeae03dfc0d649c9fa4b2ff83e6c4ec1a7860e'],
]);
const pub=new WebSocket(source.href+'/publish',{origin:'http://'+source.host,perMessageDeflate:false});
const sub=new WebSocket(result);
const ready=Promise.all([once(pub,'open'),once(sub,'open')]);
const streamId=randomUUID();
let outputId;
try{
  await ready;
  async function frame(i,number,referenceFrame){
    const r=meta.frames[i],{baseline,semanticGroups,registry,...rest}=base;
    const h={...rest,format:LIVE_FORMAT,registryRevision:0,streamId,frame:number,tick:number*4,referenceFrame,
      referenceTick:referenceFrame===null?null:referenceFrame*4,channels:liveChannelLayout(['rgb','motion'],base)};
    if(i===0)h.baseline=baseline;
    const [rgb,flow]=await Promise.all(['rgb','motion'].map(async c=>gunzipSync(await readFile(join(cap,r.name+'.'+c+'.gz')))));
    const message=once(sub,'message',{signal:AbortSignal.timeout(i===0?125000:15000)});
    pub.send(encodeLiveFrame(h,Buffer.concat([rgb,flow])));
    const [packet]=await message;
    const {header,pixels}=decodeLiveFrame(packet);
    assert.equal(header.frame,number);assert.equal(header.tick,h.tick);
    assert.deepEqual(header.channels,liveChannelLayout(['rgb'],base));
    if(i===0){assert.ok(header.baseline);outputId=header.streamId;}else assert.equal(header.streamId,outputId);
    assert.notEqual(outputId,streamId);
    const digest=createHash('sha256').update(pixels).digest('hex');
    if(referenceHashes.has(i) && number<60)assert.equal(digest,referenceHashes.get(i));
  }
  for(let i=0;i<60;i++)await frame(i,i,i===0?null:i-1);
  assert.equal((await status()).last.usedHistory,true);
  await frame(15,62,61);
  const after=await status();assert.equal(after.last.usedHistory,false);
  console.log(JSON.stringify({verifiedFrames:61,offlineHashesMatched:[0,1,59],skippedReferenceReset:true,last:after.last}));
}finally{pub.terminate();sub.terminate();}
