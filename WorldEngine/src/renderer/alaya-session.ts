import {Worker} from "node:worker_threads";
import {WebSocket} from "ws";
import {PLANES} from "../gbuffer.ts";
import type {LiveFrameHeader} from "../live-gbuffer.ts";
import {sampleSlot,type CaptureConfig} from "./render-profile.ts";

type Stamp={frame:number;tick:number;time:string;received:number};
type Encoded=Stamp & {payload:Uint8Array};
type Job=Stamp & {pixels:Uint8Array};
type Options={url:string;prompt:string;capture:CaptureConfig;latentWindow:2|4};
export function alayaPlanes(header:LiveFrameHeader,pixels:Uint8Array) {
  if(!header.channels)return Uint8Array.from(pixels);
  const count=header.width*header.height;
  const packed=new Uint8Array(count*3*PLANES.length);
  for(const [i,name] of PLANES.entries()){
    const entry=header.channels.find(c=>c.name===name);
    if(!entry)throw Error("Alaya requires "+name);
    const start=i*count*3;
    if(entry.byteLength===count*3)packed.set(pixels.subarray(entry.offset,entry.offset+entry.byteLength),start);
    else for(let p=0;p<count;p++)packed.fill(pixels[entry.offset+p],start+3*p,start+3*p+3);
  }
  return packed;
}
function send(socket:WebSocket,value:string|Uint8Array){
  return new Promise<void>((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error("Window write timed out")),30000);
    socket.send(value,e=>{clearTimeout(timeout);if(e)reject(e);else resolve();});
  });
}
export class AlayaSession {
  private options:Options;
  private source="";
  private worker?:Worker;
  private socket?:WebSocket;
  private busy=false;
  private pending?:Job;
  private frames:Encoded[]=[];
  private bytes=0;
  private tick=-1;
  private retryAfter=0;
  private sessionId="";
  private epoch="";
  private sending=false;
  private update?:{id:string;prompt:string;done:PromiseWithResolvers<string>};
  private epochFloor=-1;
  private sizes:number[]=[];
  private metrics={state:"idle",error:"",captureSlotsMissed:0,compressionDropped:0,receivedFrames:0,
    encodedFrames:0,sentFrames:0,lastReceivedFrame:-1,lastReceivedTick:-1,lastSentFrame:-1,lastSentTick:-1,
    lastWindowUploadMs:0,lastWindowAgeMs:0};
  get status(){
    const sizes=[...this.sizes].sort((a,b)=>a-b);
    return {...this.metrics,streamId:this.source||null,sessionId:this.sessionId||null,epoch:this.epoch||null,
      cachedFrames:this.frames.length,cachedBytes:this.bytes,
      meanFrameBytes:sizes.length?Math.round(sizes.reduce((a,b)=>a+b,0)/sizes.length):0,
      p95FrameBytes:sizes[Math.ceil(sizes.length*.95)-1]??0};
  }
  constructor(options:Options){this.options=options;}
  close(){
    this.update?.done.reject(Error("GPU session closed during prompt update"));
    this.update=undefined;this.epochFloor=-1;
    const socket=this.socket,worker=this.worker;
    this.socket=undefined;this.worker=undefined;
    socket?.terminate();void worker?.terminate();
    this.source="";this.frames=[];this.bytes=0;this.pending=undefined;
    this.tick=-1;this.busy=false;this.sending=false;this.sessionId="";this.epoch="";
    this.metrics.state="idle";this.retryAfter=0;
  }
  async updatePrompt(prompt:string){
    const socket=this.socket;
    if(!socket || !this.sessionId || this.update)throw Error("No available GPU session");
    const update=this.update={id:"prompt-"+crypto.randomUUID(),prompt,done:Promise.withResolvers<string>()};
    const timer=setTimeout(()=>{if(this.update===update)this.fail("Prompt update timed out");},60000);
    void send(socket,JSON.stringify({jsonrpc:"2.0",id:update.id,method:"session.update",
      params:{session_id:this.sessionId,prompt}})).catch(e=>{if(this.update===update)this.fail(e);});
    try{return await update.done.promise;}finally{clearTimeout(timer);}
  }
  private fail(reason:unknown){
    this.close();
    this.metrics.error=String(reason);this.metrics.state="retrying";this.retryAfter=Date.now()+2000;
  }
  offer(h:LiveFrameHeader,pixels:Uint8Array){
    if(Date.now()<this.retryAfter)return;
    try{
      if(h.channels && !PLANES.every(name=>h.channels!.some(c=>c.name===name))){
        if(this.source)this.close();
        this.metrics.state="waiting-for-inputs";
        return;
      }
      if(h.streamId!==this.source){this.close();this.start(h.streamId);}
      if(h.tick<=this.tick)return;
      const fps=this.options.capture.fps;
      if(this.tick>=0)this.metrics.captureSlotsMissed+=Math.max(0,sampleSlot(h.tick,fps)-sampleSlot(this.tick,fps)-1);
      this.tick=h.tick;
      this.metrics.receivedFrames++;this.metrics.lastReceivedFrame=h.frame;this.metrics.lastReceivedTick=h.tick;
      const job={frame:h.frame,tick:h.tick,received:performance.now(),time:String(BigInt(h.tick)*1000000000n/BigInt(h.tickRate)),pixels:alayaPlanes(h,pixels)};
      if(this.busy){if(this.pending)this.metrics.compressionDropped++;this.pending=job;}
      else this.encode(job);
    }catch(error){this.fail(error);}
  }
  private encode(job:Job){
    this.busy=true;
    this.worker!.postMessage(job,[job.pixels.buffer as ArrayBuffer]);
  }
  private start(source:string){
    this.source=source;
    this.metrics.state="connecting";
    const worker=this.worker=new Worker(new URL("./alaya-encoder.mjs",import.meta.url),{execArgv:[]});
    worker.on("error",e=>{if(this.worker===worker)this.fail(e);});
    worker.on("message",(frame:Encoded)=>{
      if(this.worker!==worker)return;
      if(frame.tick>this.epochFloor){this.frames.push(frame);this.bytes+=frame.payload.length;}
      this.metrics.encodedFrames++;this.sizes.push(frame.payload.length);
      if(this.sizes.length>256)this.sizes.shift();
      // Retain at least one full model window even at the largest allowed resolution.
      while(this.frames.length>32 || (this.frames.length>4*this.options.latentWindow && this.bytes>128*1024*1024))
        this.bytes-=this.frames.shift()!.payload.length;
      this.busy=false;
      if(this.pending){const job=this.pending;this.pending=undefined;this.encode(job);}
    });
    const socket=this.socket=new WebSocket(this.options.url,{perMessageDeflate:false,handshakeTimeout:10000,maxPayload:1024*1024});
    socket.on("error",e=>{if(this.socket===socket)this.fail(e);});
    socket.on("close",()=>{if(this.socket===socket)this.fail("GPU connection closed");});
    socket.on("open",()=>{
      if(this.socket!==socket)return;
      const {width,height}=this.options.capture;
      socket.send(JSON.stringify({jsonrpc:"2.0",id:"open",method:"session.open",params:{
        source_session_id:source,prompt:this.options.prompt,width,height,latent_window:this.options.latentWindow
      }}));
    });
    socket.on("message",(raw,binary)=>{
      if(this.socket!==socket)return;
      void this.receive(socket,raw.toString(),binary).catch(e=>{if(this.socket===socket)this.fail(e);});
    });
  }
  private async receive(socket:WebSocket,text:string,binary:boolean){
    if(binary)throw Error("Unexpected GPU binary message");
    const msg=JSON.parse(text);
    if(msg.jsonrpc!=="2.0")throw Error("Invalid JSON-RPC version");
    if(this.update && msg.id===this.update.id){
      const update=this.update;
      if(msg.error){this.update=undefined;update.done.reject(Error(JSON.stringify(msg.error)));return;}
      if(msg.result?.session_id!==this.sessionId || BigInt(msg.result.epoch)<=BigInt(this.epoch))
        throw Error("Invalid prompt update acknowledgement");
      this.epoch=String(msg.result.epoch);this.options.prompt=update.prompt;
      this.frames=[];this.bytes=0;this.epochFloor=this.tick;
      this.update=undefined;update.done.resolve(this.epoch);return;
    }
    if(msg.error || msg.method==="session.error")throw Error(JSON.stringify(msg.error??msg.params));
    if(msg.id==="open" && msg.result){
      if(typeof msg.result.session_id!=="string" || !msg.result.session_id || !/^[1-9]\d*$/.test(msg.result.epoch))
        throw Error("Invalid GPU session.open result");
      this.sessionId=msg.result.session_id;this.epoch=String(msg.result.epoch);
      this.metrics.state="connected";this.metrics.error="";return;
    }
    if(msg.method!=="window.get")return;
    const p=msg.params;
    // The scheduler can start its new pull before the update acknowledgement is delivered.
    if(this.update){
      await send(socket,JSON.stringify({jsonrpc:"2.0",id:msg.id,error:{code:-32004,message:"Changing prompt"}}));return;
    }
    const {width,height}=this.options.capture;
    const format=`uint8[5,${height},${width},3]`;
    const initial=p.phase==="initial";
    if(!this.sessionId || this.sending || p.width!==width || p.height!==height || p.format!==format || p.compression!=="lz4-frame" ||
      p.session_id!==this.sessionId || String(p.epoch)!==this.epoch || p.request_id!==msg.id ||
      p.sampling!=="latest-uniform" || (!initial && p.phase!=="resumed") ||
      (initial ? (p.after_frame_id!=null || p.after_timestamp_ns!=null) : (p.after_frame_id==null || p.after_timestamp_ns==null)) ||
      p.count!==4*this.options.latentWindow-(initial?3:0) || !Number.isSafeInteger(p.max_span_ms) || p.max_span_ms<0)
      throw Error("Invalid GPU window request");
    const boundary=BigInt(p.after_timestamp_ns??-1);
    const available=this.frames.filter(f=>f.frame>Number(p.after_frame_id??-1) && BigInt(f.time)>boundary);
    // A fresh initial window needs no older history. Resume uniformly up to the newest frame.
    const candidates=initial ? available.slice(-p.count) : available;
    const frames=candidates.length<=p.count ? candidates : Array.from({length:p.count},(_,i)=>
      candidates[Math.round(i*(candidates.length-1)/(p.count-1))]);
    const span=frames.length ? BigInt(frames.at(-1)!.time)-(boundary<0n?BigInt(frames[0].time):boundary):0n;
    if(frames.length<p.count || (p.max_span_ms>0 && span>BigInt(p.max_span_ms)*1000000n)){
      const gap=p.max_span_ms>0 && span>BigInt(p.max_span_ms)*1000000n;
      await send(socket,JSON.stringify({jsonrpc:"2.0",id:msg.id,error:{code:gap?-32005:-32004,message:gap?"Window span exceeded":"Waiting for frames"}}));
      if(gap && this.socket===socket)this.fail("Source gap exceeds requested window span");
      return;
    }
    this.sending=true;
    const metadata={session_id:p.session_id,epoch:p.epoch,request_id:p.request_id,window_id:p.window_id,
      phase:p.phase,width,height,format,compression:"lz4-frame",modalities:PLANES,source_session_id:this.source,
      frames:frames.map(f=>({frame_id:String(f.frame),timestamp_ns:f.time,payload_bytes:f.payload.length}))};
    const started=performance.now();
    this.metrics.lastWindowAgeMs=Math.round(started-frames.at(-1)!.received);
    await send(socket,JSON.stringify({jsonrpc:"2.0",id:msg.id,result:metadata}));
    for(const f of frames){
      await send(socket,f.payload);
      if(this.socket!==socket)return;
      this.metrics.sentFrames++;this.metrics.lastSentFrame=f.frame;this.metrics.lastSentTick=f.tick;
    }
    this.metrics.lastWindowUploadMs=Math.round(performance.now()-started);
    this.sending=false;
  }
}
