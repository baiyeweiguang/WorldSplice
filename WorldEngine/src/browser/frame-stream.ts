import {encodeLiveFrame,type LiveFrameHeader} from "../live-gbuffer.ts";
import type {WorldState} from "../world/state.ts";
import {previewCapture,type CaptureConfig} from "../renderer/render-profile.ts";
import {PLANES} from "../gbuffer.ts";
import type {LiveChannel} from "../capture-channels.ts";
import type {EntityRegistrySnapshot} from "../proxy-channels.ts";
/** Owns the local transport, its sequence numbers and the baseline required by new consumers. */
export class FrameStream {
  channels:readonly LiveChannel[] = PLANES;
  readonly capture:CaptureConfig;
  constructor(capture=previewCapture){this.capture=capture;}
  private socket?:WebSocket;
  private baselineSent=false;
  private registryRevision=-1;
  private lastPacketBytes=1;
  private index=0;
  id=crypto.randomUUID();
  get writable(){
    return this.socket?.readyState===WebSocket.OPEN && this.socket.bufferedAmount<this.lastPacketBytes;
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
    this.id=crypto.randomUUID();
    this.index=0;
    this.baselineSent=false;
    this.registryRevision=-1;
    this.lastPacketBytes=1;
  }
  nextIndex(){return this.index++;}
  publish(frame:LiveFrameHeader,payload:Uint8Array,baseline:WorldState,registry?:EntityRegistrySnapshot):boolean {
    if(frame.streamId!==this.id || !this.writable)return false;
    const packet=encodeLiveFrame({
      ...frame,
      baseline:this.baselineSent ? undefined : baseline,
      registry:registry && this.registryRevision!==registry.revision ? registry.entities : undefined,
    },payload);
    this.socket!.send(packet);
    this.lastPacketBytes=packet.byteLength;
    this.baselineSent=true;
    this.registryRevision=frame.registryRevision;
    return true;
  }
}
