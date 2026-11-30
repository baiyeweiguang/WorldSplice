import {encodeLiveFrame,type LiveFrameHeader} from "../live-gbuffer.ts";
import type {WorldState} from "../world/state.ts";

import {previewCapture,type CaptureConfig} from "../renderer/render-profile.ts";
import {frameBytes} from "../gbuffer.ts";
import {channelComponents,type Channel} from "../capture-channels.ts";
/** Owns the local transport, its sequence numbers and the baseline required by new consumers. */
export class FrameStream {
  channels?:Channel[];
  readonly capture:CaptureConfig;
  constructor(capture=previewCapture){this.capture=capture;}
  private socket?:WebSocket;
  private baselineRevision=-1;
  private index=0;
  id=crypto.randomUUID();
  get writable(){
    const budget=this.channels?this.channels.reduce((sum,c)=>sum+channelComponents[c],0)*this.capture.width*this.capture.height:frameBytes(this.capture);
    return this.socket?.readyState===WebSocket.OPEN && this.socket.bufferedAmount<budget;
  }
  connect(url?:string){
    if(!url && !this.socket)return false;
    if(url && this.socket?.url===url && this.socket.readyState<=WebSocket.OPEN)return false;
    this.socket?.close();
    this.socket=url ? new WebSocket(url) : undefined;
    this.rotate();
    return true;
  }
  rotate(){
    this.id=crypto.randomUUID();this.index=0;this.baselineRevision=-1;
  }
  nextIndex(){return this.index++;}
  publish(frame:LiveFrameHeader,pixels:Uint8Array,baseline:WorldState):boolean {
    if(frame.streamId!==this.id || !this.writable)return false;
    const packet=this.baselineRevision===baseline.revision ? {...frame,semanticGroups:undefined} : {...frame,baseline};
    this.socket!.send(encodeLiveFrame(packet,pixels));
    this.baselineRevision=baseline.revision;return true;
  }
}
