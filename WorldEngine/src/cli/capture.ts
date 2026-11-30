import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PNG } from "pngjs";
import { endianness } from "node:os";
import {channelLayout, dlssInputs, selectChannels} from "../capture-channels.ts";
import {alayaInputs} from "../renderer/render-profile.ts";
import { dimensionsSchema, fpsSchema, frameBytes, frameImagePath, framePath, GBUFFER_FORMAT, sequenceSchema, type Dimensions, type Sequence } from "../gbuffer.ts";
import { TICK_RATE, worldSchema } from "../world/state.ts";
import { createSequenceDirectory, positiveInteger, required, runCli, sha256, workspacePath, writeJson } from "./files.ts";
import { readWorldInput, worldInput } from "./world-input.ts";

import { withWorldPage } from "./world-page.ts";

function motionNpy(bytes:Buffer,{width,height}:Dimensions){
  const description=`{'descr': '<f4', 'fortran_order': False, 'shape': (${height}, ${width}, 2), }`;
  const length=Math.ceil((10+description.length+1)/64)*64-10;
  const header=Buffer.alloc(10+length,32);
  header.set([0x93,78,85,77,80,89,1,0]);
  header.writeUInt16LE(length,8);header.write(description,10,"ascii");
  header[header.length-1]=10;
  return Buffer.concat([header,bytes]);
}

async function writeFrameImage(directory: string, file: string, encoded: string | undefined, size: Dimensions) {
  if (!encoded) throw new Error(`Missing readback for ${file}`);
  const bytes = Buffer.from(encoded, "base64");
  const { width, height } = PNG.sync.read(bytes);
  if (width !== size.width || height !== size.height) throw new Error(`Unexpected image dimensions for ${file}`);
  await writeFile(join(directory, file), bytes, { flag: "wx" });
  return { file, sha256: sha256(bytes) };
}

runCli(async () => {
  const { values } = parseArgs({ options: {
    world: { type: "string" },
    out: { type: "string" },
    frames: { type: "string", default: "29" },
    fps: { type: "string" },
    width: { type: "string" },
    height: { type: "string" },
    browser: { type: "string", default: process.platform === "win32" ? "msedge" : "chromium" },
    images: { type: "boolean", default: false },
    channels: { type: "string" },
    profile: { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: npm run capture -- --world <workspace|snapshot.json> --out <directory> [--frames N] [--fps N] [--width W] [--height H] [--browser msedge|chrome|chromium] [--images | --channels rgb,semantic | --channels all | --profile alaya|dlss5-input]");
    return;
  }

  const destination = workspacePath(required(values.out, "out"));
  if(values.profile!==undefined && !["alaya","dlss5-input","custom"].includes(values.profile))throw Error("Unknown renderer profile");
  if(values.profile==="custom" && !values.channels)throw Error("--profile custom requires --channels");
  if([values.profile==="alaya" || values.profile==="dlss5-input",values.channels!==undefined,values.images].filter(Boolean).length>1)
    throw Error("Choose one of --profile, --channels or --images");
  const preset=values.profile==="alaya"?alayaInputs.required:values.profile==="dlss5-input"?dlssInputs:undefined;
  const names=preset?selectChannels(preset):values.channels!==undefined?selectChannels(values.channels.split(",").map(name=>name.trim())):undefined;
  const defaults=values.profile==="alaya"?alayaInputs:{width:320,height:180,fps:30};
  const input = await worldInput(required(values.world, "world"));
  const source = await readWorldInput(input);
  const size = dimensionsSchema.parse({
    width: positiveInteger(values.width??String(defaults.width), "--width"),
    height: positiveInteger(values.height??String(defaults.height), "--height"),
  });
  const count = positiveInteger(values.frames, "--frames");
  const fps = fpsSchema.parse(positiveInteger(values.fps??String(defaults.fps), "--fps"));
  // 每个采样间隔包含的物理步数，首帧直接使用存档的 tick。
  const ticksPerFrame = TICK_RATE / fps;
  if (!Number.isSafeInteger(source.tick + (count - 1) * ticksPerFrame)) throw new Error("Frame ticks exceed the supported integer range");
  if (!["msedge", "chrome", "chromium"].includes(values.browser)) throw new Error("Use --browser msedge, chrome or chromium");

  await withWorldPage(source.worldId,input.path,values.browser,async page=>{
    const worldStart = worldSchema.parse(await page.evaluate(({ snapshot, size }) => window.worldCapture!.initialize(JSON.parse(snapshot), size), { snapshot: JSON.stringify(source), size }));
    const directory = await createSequenceDirectory(destination);
    const frames: Sequence["frames"] = [];
    const namedFrames=[];
    let semanticGroups:string[]|undefined;
    let roundId:string|undefined;
    await writeJson(join(directory, "world-start.json"), worldStart);

    for (let index = 0; index < count; index++) {
      if(names){
        const result=await page.evaluate(({ticks,names})=>window.worldCapture!.named(ticks,names),{ticks:index===0?0:ticksPerFrame,names});
        roundId??=result.roundId;
        if(roundId!==result.roundId || result.tick!==source.tick+index*ticksPerFrame || !result.projection)throw Error("Invalid named frame");
        semanticGroups??=result.semanticGroups;
        const files:Record<string,{file:string;sha256:string}>={};
        for(const {name,byteLength} of channelLayout(names,size)){
          const data=Buffer.from(result.channels[name]!,"base64");
          if(data.length!==byteLength)throw Error("Invalid "+name+" length");
          if(name==="motion"){
            const file="frames/"+String(index).padStart(6,"0")+".motion.npy";
            const bytes=motionNpy(data,size);
            await writeFile(join(directory,file),bytes,{flag:"wx"});
            files[name]={file,sha256:sha256(bytes)};
            continue;
          }
          const grayscale=name==="semantic" || data.length===size.width*size.height;
          const png=new PNG(size);
          png.data=Buffer.alloc(data.length);
          data.copy(png.data);
          if(name==="semantic" && endianness()==="LE")png.data.swap16();
          const colorType=grayscale?0:2;
          const encoded=PNG.sync.write(png,{colorType,inputColorType:colorType,bitDepth:name==="semantic"?16:8});
          const file="frames/"+String(index).padStart(6,"0")+"."+name+".png";
          await writeFile(join(directory,file),encoded,{flag:"wx"});
          files[name]={file,sha256:sha256(encoded)};
        }
        namedFrames.push({index,tick:result.tick,camera:result.camera,projection:result.projection,state:result.state,files,
          referenceFrame:result.referenceFrame,referenceTick:result.referenceTick});
        continue;
      }
      const result = await page.evaluate(({ ticks, images }) => window.worldCapture!.next(ticks, images),
        { ticks: index === 0 ? 0 : ticksPerFrame, images: values.images });
      const bytes = Buffer.from(result.bytes, "base64");
      roundId??=result.roundId;
      if (result.roundId!==roundId || !result.projection || bytes.length !== frameBytes(size) || result.tick !== source.tick + index * ticksPerFrame) {
        throw new Error(`Invalid readback at frame ${index}`);
      }
      const file = framePath(index, "gbuf");
      await writeFile(join(directory, file), bytes, { flag: "wx" });
      const images = values.images ? {
        rgb: await writeFrameImage(directory, frameImagePath(index, "rgb"), result.rgb, size),
        whiteModel: await writeFrameImage(directory, frameImagePath(index, "white-model"), result.whiteModel, size),
      } : undefined;
      frames.push({ index, tick: result.tick, camera:result.camera, projection:result.projection, state:result.state, file, sha256: sha256(bytes), images });
    }

    const worldEnd = worldSchema.parse(await page.evaluate(() => window.worldCapture!.snapshot()));
    await writeJson(join(directory, "world-end.json"), worldEnd);
    // 帧和前后快照都写完后才保存清单，作为采集完成的标记。
    await writeJson(join(directory, "manifest.json"), names?{
      schemaVersion:2,format:"cwm-channels-v1",...size,fps,tickRate:TICK_RATE,worldId:source.worldId,worldRevision:source.revision,
      roundId,channels:channelLayout(names,size),semanticGroups:semanticGroups?.map((key,i)=>({id:i+2,key})),frames:namedFrames,
    }:sequenceSchema.parse({
      schemaVersion: 1, format: GBUFFER_FORMAT, ...size, fps, tickRate: TICK_RATE,
      worldId: source.worldId, worldRevision: source.revision, roundId, camera: source.camera, frames,
    }));
    console.log(`Captured ${count} G-Buffer frames (${size.width}x${size.height}, ${fps} FPS) in ${directory}`);
  });
});
