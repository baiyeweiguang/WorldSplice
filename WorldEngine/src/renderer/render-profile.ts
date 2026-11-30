import {z} from "zod";
import {dimensionsSchema,PLANES} from "../gbuffer.ts";
import {TICK_RATE} from "../world/state.ts";

export const alayaInputs={required:PLANES,width:832,height:448,fps:12};
export const captureSchema = dimensionsSchema.safeExtend({
  fps:z.int().min(1).max(TICK_RATE), inputProfile:z.literal("alaya").optional(),
});
export type CaptureConfig = z.infer<typeof captureSchema>;
export const previewCapture:CaptureConfig = {width:320,height:180,fps:15};
export type RenderProfile = {
  capture: CaptureConfig;
  output: {kind:"preview"} | {kind:"alaya";world:string;url:string;prompt:string;latentWindow:2|4};
};

/** Called once by the host. Only the resolved capture settings cross into the browser. */
export function loadRenderProfile(env:Record<string,string|undefined>):RenderProfile {
  const name=env.WORLDSPLICE_RENDER_PROFILE ?? "preview";
  if(name!=="preview" && name!=="alaya")throw Error("Unknown WORLDSPLICE_RENDER_PROFILE: "+name);
  const defaults=name==="preview" ? previewCapture : alayaInputs;
  const capture=captureSchema.parse({
    ...(name==="alaya"?{inputProfile:"alaya"}:{}),
    width:Number(env.WORLDSPLICE_CAPTURE_WIDTH??defaults.width),
    height:Number(env.WORLDSPLICE_CAPTURE_HEIGHT??defaults.height),
    fps:Number(env.WORLDSPLICE_CAPTURE_FPS??defaults.fps),
  });
  if(name==="preview")return {capture,output:{kind:"preview"}};
  const world=env.ALAYA_WORLD, url=env.ALAYA_STREAM_URL, prompt=env.ALAYA_PROMPT?.trim();
  const latentWindow=Number(env.ALAYA_LATENT_WINDOW??4);
  if(!world || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(world) || !url || !/^wss?:$/.test(new URL(url).protocol) || !prompt)
    throw Error("Alaya requires ALAYA_WORLD, ALAYA_STREAM_URL (ws/wss) and ALAYA_PROMPT");
  if(latentWindow!==2 && latentWindow!==4)throw Error("ALAYA_LATENT_WINDOW must be 2 or 4");
  return {capture,output:{kind:"alaya",world,url,prompt,latentWindow}};
}
export function sampleSlot(tick:number,fps:number){return Math.floor(tick*fps/TICK_RATE);}
