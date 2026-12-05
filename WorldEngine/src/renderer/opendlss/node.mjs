import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFile} from 'node:fs/promises';
import {deflateSync,inflateSync} from 'node:zlib';
import {WebSocket,WebSocketServer} from 'ws';
import {decodeLiveFrame,encodeLiveFrame,MAX_LIVE_PACKET_BYTES} from '../../live-gbuffer.ts';
import {liveChannelLayout} from '../../capture-channels.ts';

const source=new URL(process.env.DLSS_SOURCE_URL ?? 'ws://127.0.0.1:5176/api/worlds/dark-souls/gbuffer');
if(!['ws:','wss:'].includes(source.protocol)) throw Error('Invalid source URL');
const port=Number(process.env.DLSS_OUTPUT_PORT ?? 19359);
const host=process.env.DLSS_SSH_HOST, runtime=process.env.DLSS_RUNTIME ?? '/opt/opendlss-nr/webgpu';
if(!host || !/^[a-zA-Z0-9_][\w.@-]*$/.test(host) || !/^\/[\w./-]+$/.test(runtime)) throw Error('Set DLSS_SSH_HOST and an absolute DLSS_RUNTIME');
const preview=await readFile(new URL('./preview.html',import.meta.url));
const peers=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:1024});
const delivered=new WeakMap();
const status={state:'connecting',source:source.href,received:0,rendered:0,dropped:0,historyFrames:0,last:null,error:null};
let stream,pending,inFlight=0,retryTimer,worker,stopping=false;
let baselinePacket,latest,upstream;
function reset(){
  stream=undefined;pending=undefined;baselinePacket=undefined;latest=undefined;status.last=null;
}
function send(peer){
  if(!latest || peer.readyState!==WebSocket.OPEN || peer.bufferedAmount>latest.length)return;
  if(delivered.get(peer)!==baselinePacket){
    if(latest!==baselinePacket)peer.send(baselinePacket);
    delivered.set(peer,baselinePacket);
  }
  peer.send(latest);
}
function startWorker(){
  const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=3',
    host,runtime+'/launch '+runtime+'/gpu-worker.mjs'],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:child.stdout});
  const calls=[];
  function fail(err){
    if(worker?.child===child)worker=undefined;
    for(const call of calls.splice(0))call.reject(err);
    child.kill();
  }
  lines.on('line',line=>{
    const current=calls.shift();
    if(!current){fail(Error('Unexpected GPU reply'));return;}
    current.resolve(line);
  });
  child.on('error',fail);child.stdin.on('error',fail);
  child.once('close',(code)=>fail(Error('GPU worker exited: '+code)));
  const api={child, async render(header,raw,history){
    const timer=setTimeout(()=>fail(Error('GPU response timeout')),120000);
    try{
      const reply=await new Promise((resolve,reject)=>{
        calls.push({resolve,reject});
        child.stdin.write(JSON.stringify({width:header.width,height:header.height,history,
          data:deflateSync(raw,{level:1}).toString('base64')})+'\n');
      });
      const size=header.width*header.height*3;
      const rgb=inflateSync(Buffer.from(reply,'base64'),{maxOutputLength:size});
      if(rgb.length!==size)throw Error('Invalid GPU output size');
      return rgb;
    }finally{clearTimeout(timer);}
  }};
  return api;
}
function drain(){
  if(!pending || stopping || retryTimer || inFlight>=3)return;
  const job=pending;pending=undefined;
  inFlight++;
  void render(job).finally(()=>{inFlight--;drain();});
}
async function render(job){
  const {header,pixels,owner,rgb,motion}=job;
  const gpu=worker??=startWorker();
  try{
    // SSH preserves order; the worker processes its stdin sequentially.
    const previous=owner.submitted;
    const used=Boolean(previous && gpu===previous.gpu && header.width===previous.width && header.height===previous.height &&
      header.referenceFrame===previous.frame && header.referenceTick===previous.tick);
    owner.submitted={frame:header.frame,tick:header.tick,width:header.width,height:header.height,gpu};
    const channel=c=>pixels.subarray(c.offset,c.offset+c.byteLength);
    status.state='rendering';
    const start=performance.now();
    const output=await gpu.render(header,Buffer.concat([channel(rgb),channel(motion)]),used);
    if(stream!==owner || worker!==gpu)return;
    const {referenceFrame,referenceTick,registry,baseline,...rest}=header;
    const outHeader={...rest,streamId:owner.outputId,registryRevision:0,channels:liveChannelLayout(['rgb'],header)};
    if(!baselinePacket)outHeader.baseline=owner.baseline;
    latest=Buffer.from(encodeLiveFrame(outHeader,output));
    baselinePacket??=latest;
    status.rendered++;
    if(used)status.historyFrames++;
    status.last={sourceStreamId:header.streamId,streamId:owner.outputId,frame:header.frame,tick:header.tick,usedHistory:used,
      width:header.width,height:header.height,roundTripMs:Math.round(performance.now()-start),publishedAt:new Date().toISOString()};
    status.state='streaming';status.error=null;
    for(const peer of peers.clients)send(peer);
  }catch(err){
    if(worker===gpu){worker=undefined;gpu.child.kill();}
    if(stream!==owner || stopping)return;
    status.state='worker-error';status.error=String(err);console.error(status.error);
    if(!pending || pending.header.frame<header.frame)pending=job;
    retryTimer??=setTimeout(()=>{retryTimer=undefined;drain();},1000);
  }
}
function subscribe(){
  if(stopping)return;
  const ws=new WebSocket(source,{perMessageDeflate:false,maxPayload:MAX_LIVE_PACKET_BYTES,handshakeTimeout:8000});
  upstream=ws;
  ws.on('open',()=>{status.state='waiting-for-publisher';status.error=null;});
  ws.on('error',err=>{status.error=err.message;});
  ws.on('close',()=>{
    reset();status.state='source-disconnected';if(!stopping)setTimeout(subscribe,1000);
  });
  ws.on('message',(packet,binary)=>{
    try{
      if(!binary)throw Error('Expected a binary source frame');
      const {header,pixels}=decodeLiveFrame(packet);
      status.received++;
      if(stream?.id!==header.streamId){
        reset();
        if(!header.baseline)throw Error('Waiting for source baseline');
        stream={id:header.streamId,outputId:randomUUID(),baseline:header.baseline};
      }
      const rgb=header.channels.find(c=>c.name==='rgb'), motion=header.channels.find(c=>c.name==='motion');
      if(!rgb || !motion){status.state='waiting-for-rgb-motion';return;}
      if(pending)status.dropped++;
      pending={header,pixels,owner:stream,rgb,motion};
      void drain();
    }catch(err){status.error=String(err);status.state='invalid-input';}
  });
}
function local(req){
  const {host,origin}=req.headers;
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host??'') && (!origin || origin==='http://'+host);
}
const server=createServer((req,res)=>{
  if(!local(req)){res.writeHead(403).end();return;}
  res.setHeader('Cache-Control','no-store');
  if(req.url==='/status'){
    const idle=status.state==='streaming' && Date.now()-Date.parse(status.last.publishedAt)>3000;
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...status,state:idle?'source-idle':status.state,inFlight,subscribers:peers.clients.size}));return;
  }
  if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(preview);return;}
  res.writeHead(404).end();
});
server.on('upgrade',(req,socket,head)=>{
  if(!local(req) || req.url!=='/rgb'){socket.destroy();return;}
  peers.handleUpgrade(req,socket,head,peer=>{peer.on('error',()=>peer.terminate());send(peer);});
});
server.listen(port,'127.0.0.1',()=>{console.log('DLSS output http://127.0.0.1:'+port);subscribe();});
function stop(){stopping=true;pending=undefined;upstream?.terminate();worker?.child.kill();for(const peer of peers.clients)peer.terminate();server.close();}
process.once('SIGINT',stop);process.once('SIGTERM',stop);
