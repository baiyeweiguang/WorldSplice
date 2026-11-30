import { WebSocket } from "ws";
import type {LiveFrameHeader} from "../../live-gbuffer.ts";
import type {Dimensions} from "../../gbuffer.ts";
import { decodeLiveFrame } from "../../live-gbuffer.ts";
import { frameBytes } from "../../gbuffer.ts";

// 每个世界最多有一个发布连接，缓存最近一帧供新订阅者立即读取。
type Channel = {
  publisher?: WebSocket; subscribers: Set<WebSocket>; latest?: Buffer; baseline?: Buffer;
  last?: {streamId:string;frame:number;tick:number;roundId:string;worldRevision:number;worldId:string};
};

/** 校验发布的实时帧，并按工作区向订阅者转发。 */
export function createGBufferRelay(output?:{
    size(workspace:string):Dimensions;
    offer(workspace:string,header:LiveFrameHeader,pixels:Uint8Array):void;
    close(workspace:string):void;
  }) {
  const channels = new Map<string, Channel>();
  const deliveredBaseline=new WeakMap<WebSocket,Buffer>();
  return function attach(workspace: string, socket: WebSocket, publish: boolean): void {
    const channel: Channel = channels.get(workspace) ?? { subscribers: new Set() };
    channels.set(workspace, channel);
    socket.on("error", () => socket.terminate());
    socket.once("close", () => {
      channel.subscribers.delete(socket);
      if (channel.publisher === socket) {
        output?.close(workspace);
        channel.publisher = undefined;
        channel.latest = undefined;
        channel.baseline = undefined;
      }
      if (!channel.publisher && channel.subscribers.size === 0) channels.delete(workspace);
    });

    if (!publish) {
      channel.subscribers.add(socket);
      if (channel.baseline) {
        socket.send(channel.baseline);
        deliveredBaseline.set(socket,channel.baseline);
      }
      if (channel.latest && channel.latest !== channel.baseline) socket.send(channel.latest);
      return;
    }
    if (channel.publisher?.readyState === WebSocket.OPEN) {
      socket.close(1008, "当前世界已有发布者");
      return;
    }
    channel.publisher = socket;
    channel.latest = undefined;
    channel.baseline = undefined;
    channel.last = undefined;
    socket.on("message", (data, binary) => {
      if (channel.publisher !== socket) return;
      try {
        if (!binary || !Buffer.isBuffer(data)) throw new Error("Expected a binary WebSocket frame");
        const {header,pixels} = decodeLiveFrame(data);
        const size=output?.size(workspace);
        if(size && (header.width!==size.width || header.height!==size.height))throw Error("Unexpected capture dimensions");
        const last=channel.last;
        if(last?.streamId===header.streamId) {
          if(header.frame<=last.frame || header.tick<last.tick || header.roundId!==last.roundId ||
            header.worldRevision!==last.worldRevision || header.worldId!==last.worldId)
            throw Error("Frame is out of order or changed identity within a stream");
        } else if(!header.baseline)throw Error("Missing baseline for new stream");
        channel.last={streamId:header.streamId,frame:header.frame,tick:header.tick,
          roundId:header.roundId,worldRevision:header.worldRevision,worldId:header.worldId};
        output?.offer(workspace,header,pixels);
        channel.latest = data;
        if (header.baseline) channel.baseline = data;
        // 各订阅连接独立检查积压，慢连接会跳帧。
        for (const subscriber of channel.subscribers) {
          if (subscriber.readyState === WebSocket.OPEN && subscriber.bufferedAmount <= pixels.byteLength) {
            if(channel.baseline && deliveredBaseline.get(subscriber)!==channel.baseline) {
              if(channel.baseline!==data)subscriber.send(channel.baseline);
              deliveredBaseline.set(subscriber,channel.baseline);
            }
            subscriber.send(data);
          }
        }
      } catch {
        socket.close(1003, "G-Buffer 帧无效");
      }
    });
  };
}
