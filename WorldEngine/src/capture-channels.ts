import { PLANES, type Dimensions } from "./gbuffer.ts";

export const CHANNELS = ["rgb", ...PLANES, "whiteModel", "semantic", "motion"] as const;
export const dlssInputs = ["rgb","whiteModel","motion"] as const;
export type Channel = typeof CHANNELS[number];
export type ChannelPixels = Partial<Record<Channel, Uint8Array<ArrayBuffer>>>;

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

export function channelLayout(names:readonly Channel[],size:Dimensions) {
  let offset=0;
  return selectChannels(names).map(name=>{
    const byteLength=size.width*size.height*channelComponents[name];
    const entry={name,encoding:channelEncoding[name],offset,byteLength};
    offset+=byteLength;
    return entry;
  });
}
