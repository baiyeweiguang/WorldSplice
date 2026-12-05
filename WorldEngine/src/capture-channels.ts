import { PLANES, type Dimensions } from "./gbuffer.ts";

export const CHANNELS = ["rgb", ...PLANES, "whiteModel", "semantic", "motion"] as const;
export const dlssInputs = ["rgb","whiteModel","motion"] as const;
export const STRUCTURE_CHANNELS = ["bbox3d", "skeleton3d"] as const;
export const LIVE_CHANNELS = [...CHANNELS, ...STRUCTURE_CHANNELS] as const;
export const proxyInputs = ["rgb", "depth", "whiteModel", "semantic", ...STRUCTURE_CHANNELS] as const;
export type Channel = typeof CHANNELS[number];
export type StructureChannel = typeof STRUCTURE_CHANNELS[number];
export type LiveChannel = typeof LIVE_CHANNELS[number];
export type ChannelPixels = Partial<Record<Channel, Uint8Array<ArrayBuffer>>>;
export type StructurePayload = { bytes: Uint8Array<ArrayBuffer>; count: number };
export type StructurePayloads = Partial<Record<StructureChannel, StructurePayload>>;

export function selectChannels(names: readonly string[]): Channel[] {
  if (names.length === 1 && names[0] === "all") return [...CHANNELS];
  if (!names.length || names.some(name => !CHANNELS.some(channel => channel === name)))
    throw Error("Choose at least one channel from " + CHANNELS.join(", "));
  if (new Set(names).size !== names.length) throw Error("Duplicate capture channel");
  return CHANNELS.filter(name => names.includes(name));
}

export const channelEncoding = {
  rgb:"srgb8", albedo:"srgb8", depth:"linear-z16be-coverage8", metallic:"unorm8",
  normal:"world-xyz-unorm8", roughness:"unorm8", whiteModel:"unorm8", semantic:"uint16be",
  motion:"float32le-xy-pixels-reference-minus-current-nan",
} as const;

export const channelComponents:Record<Channel,number> = {
  rgb:3, albedo:3, depth:3, metallic:1, normal:3, roughness:1, whiteModel:1, semantic:2, motion:8,
};

export function isPixelChannel(channel: LiveChannel): channel is Channel {
  return Object.hasOwn(channelComponents, channel);
}

export function usesEntityRegistry(channels: readonly LiveChannel[]) {
  return channels.some(name => name === "semantic" || !isPixelChannel(name));
}

export const liveChannelEncoding = {
  ...channelEncoding,
  bbox3d: "uint16le-id-float32le-center-quaternion-halfsize",
  skeleton3d: "uint16le-id-count-float32le-world-xyz",
} as const;

export type LiveChannelEntry = {
  name: LiveChannel;
  encoding: string;
  offset: number;
  byteLength: number;
  count?: number;
};

export function liveChannelLayout(names: readonly LiveChannel[], size: Dimensions, structure: StructurePayloads = {}) {
  const ordered = LIVE_CHANNELS.filter(name => names.includes(name));
  if (!ordered.length || ordered.length !== names.length) throw Error("Invalid live channel selection");
  let offset = 0;
  return ordered.map((name): LiveChannelEntry => {
    const base = { name, encoding: liveChannelEncoding[name], offset };
    if (isPixelChannel(name)) {
      const byteLength = size.width * size.height * channelComponents[name];
      offset += byteLength;
      return { ...base, byteLength };
    }
    const sample = structure[name];
    if (!sample) throw Error("Missing " + name + " capture");
    const byteLength = sample.bytes.byteLength;
    offset += byteLength;
    return { ...base, byteLength, count: sample.count };
  });
}

export function channelLayout(names:readonly Channel[],size:Dimensions) {
  let offset=0;
  return selectChannels(names).map(name=>{
    const byteLength=size.width*size.height*channelComponents[name];
    const entry={name,encoding:channelEncoding[name],offset,byteLength};
    offset+=byteLength;
    return entry;
  });
}
