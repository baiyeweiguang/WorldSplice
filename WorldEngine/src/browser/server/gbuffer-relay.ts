import { WebSocket } from "ws";
import { decodeLiveFrame, encodeLiveFrame, type LiveFrameHeader } from "../../live-gbuffer.ts";
import { usesEntityRegistry } from "../../capture-channels.ts";
import { readProxyChannels, type CaptureEntity } from "../../proxy-channels.ts";
import type { Dimensions } from "../../gbuffer.ts";
import type { WorldState } from "../../world/state.ts";

type Published = {
  header: LiveFrameHeader;
  packet: Buffer;
  payload: Uint8Array;
  baseline: WorldState;
  baselinePacket: Buffer;
  registry?: Map<number, CaptureEntity>;
  registryPacket?: Buffer;
  withBaseline?: Uint8Array;
  withRegistry?: Uint8Array;
};
type Channel = { publisher?: WebSocket; subscribers: Set<WebSocket>; latest?: Published };

/** Validate and relay the current sample, replaying the matching metadata when necessary. */
export function createGBufferRelay(output?: {
  size(workspace: string): Dimensions;
  offer(workspace: string, header: LiveFrameHeader, pixels: Uint8Array): void;
  close(workspace: string): void;
}) {
  const channels = new Map<string, Channel>();
  const delivered = new WeakMap<WebSocket, { streamId: string; registryRevision: number }>();

  function send(subscriber: WebSocket, current: Published) {
    const { header, baseline, registry, payload, packet } = current;
    const seen = delivered.get(subscriber);
    const needBaseline = seen?.streamId !== header.streamId;
    const needRegistry = registry && (needBaseline || seen?.registryRevision !== header.registryRevision);
    if ((needBaseline && !header.baseline) || (needRegistry && !header.registry)) {
      const cache = needBaseline ? "withBaseline" : "withRegistry";
      try {
        current[cache] ??= encodeLiveFrame({
          ...header,
          baseline: needBaseline ? baseline : header.baseline,
          registry: needRegistry ? [...registry.values()] : header.registry,
        }, payload);
      } catch {
        // Individually valid metadata can exceed the header limit when combined with the latest state.
        const { baselinePacket, registryPacket } = current;
        if (needBaseline && baselinePacket !== packet) subscriber.send(baselinePacket);
        if (needRegistry && registryPacket && registryPacket !== packet &&
          (!needBaseline || registryPacket !== baselinePacket)) subscriber.send(registryPacket);
      }
      subscriber.send(current[cache] ?? packet);
    } else subscriber.send(packet);
    delivered.set(subscriber, { streamId: header.streamId, registryRevision: header.registryRevision });
  }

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
      }
      if (!channel.publisher && channel.subscribers.size === 0) channels.delete(workspace);
    });
    if (!publish) {
      channel.subscribers.add(socket);
      if (channel.latest) send(socket, channel.latest);
      return;
    }
    if (channel.publisher?.readyState === WebSocket.OPEN) {
      socket.close(1008, "当前世界已有发布者");
      return;
    }
    channel.publisher = socket;
    channel.latest = undefined;
    socket.on("message", (packet, binary) => {
      if (channel.publisher !== socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (!binary || !Buffer.isBuffer(packet)) throw Error("Expected a binary WebSocket frame");
        const { header, pixels:payload } = decodeLiveFrame(packet);
        const size = output?.size(workspace);
        if (size && (header.width !== size.width || header.height !== size.height))
          throw Error("Unexpected capture dimensions");
        const previous = channel.latest;
        const last = previous?.header;
        const sameStream = last?.streamId === header.streamId;
        if (sameStream && (header.frame <= last.frame || header.tick < last.tick || header.roundId !== last.roundId ||
          header.worldRevision !== last.worldRevision || header.worldId !== last.worldId ||
          header.registryRevision < last.registryRevision || header.width !== last.width || header.height !== last.height ||
          header.channels.length !== last.channels.length ||
          header.channels.some(({ name }, i) => name !== last.channels[i].name)))
          throw Error("Frame is out of order or changed identity within a stream");
        const baseline = sameStream ? previous!.baseline : header.baseline;
        if (!baseline) throw Error("Missing baseline for new stream");
        let registry = sameStream ? previous!.registry : undefined;
        if (usesEntityRegistry(header.channels.map(channel => channel.name))) {
          if (!sameStream || header.registryRevision !== last.registryRevision) {
            if (!header.registry) throw Error("Missing entity registry for this frame");
            registry = new Map(header.registry.map(entry => [entry.index, entry]));
          } else if (header.registry) throw Error("Unexpected registry for the current revision");
          readProxyChannels(header.channels, payload, registry!);
        }
        output?.offer(workspace, header, payload);
        const current = channel.latest = {
          header, packet, payload, baseline, registry,
          baselinePacket: sameStream ? previous!.baselinePacket : packet,
          registryPacket: header.registry ? packet : sameStream ? previous!.registryPacket : undefined,
        };
        for (const subscriber of channel.subscribers) {
          if (subscriber.readyState === WebSocket.OPEN && subscriber.bufferedAmount <= packet.byteLength)
            send(subscriber, current);
        }
      } catch {
        socket.close(1003, "G-Buffer 帧无效");
      }
    });
  };
}
