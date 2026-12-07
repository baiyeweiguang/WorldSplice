import { makeCalibratedCamera } from "../calibrated-camera.ts";
// Runs in the world's opaque-origin iframe. The parent owns publication and the physics clock.
import * as THREE from "three";
import { FIXED_DT } from "../world/clock.ts";

import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import * as BufferGeometryUtils from "three/addons/utils/BufferGeometryUtils.js";
import { ThreeGeometry } from "./three-geometry.ts";
import { EntityRegistry } from "./entity-registry.ts";
import { isPixelChannel, usesEntityRegistry } from "../capture-channels.ts";
import { installGameCursor } from "./game-cursor.ts";
import type { DeviceInput, EntityRegistration, PreparedRevision, WorldClient } from "../world/client-sdk.d.ts";
import type { Json } from "../world/module-sdk.d.ts";
import type { WorldState, WorldMaterial } from "../world/state.ts";
import type { LiveFrameHeader } from "../live-gbuffer.ts";
import type { Dimensions } from "../gbuffer.ts";
import type { GameMessage, GameMount } from "./game-messages.ts";

Object.assign(globalThis,{THREE, worldAddons:{GLTFLoader:{GLTFLoader},SkeletonUtils,BufferGeometryUtils}});
type Snapshot=LiveFrameHeader["state"];
type Revision = {world:WorldState;assets:GameMount["assets"];abort:AbortController;plan?:PreparedRevision};

function png(canvas:HTMLCanvasElement) {
  const url=canvas.toDataURL("image/png");
  if(!url.startsWith("data:image/png;base64,"))throw Error("Could not encode capture PNG");
  return url.slice("data:image/png;base64,".length);
}

function whiteModelPng(source:Uint8Array<ArrayBuffer>,{width,height}:Dimensions) {
  const canvas=document.createElement("canvas");
  canvas.width=width;
  canvas.height=height;
  const ctx=canvas.getContext("2d",{alpha:false})!;
  const image=ctx.createImageData(width,height);
  const row=width*4;
  for(let y=0;y<height;y++){
    const from=(height-1-y)*row;
    image.data.set(source.subarray(from,from+row),y*row);
  }
  for(let alpha=3;alpha<image.data.length;alpha+=4)image.data[alpha]=255;
  ctx.putImageData(image,0,0);
  return png(canvas);
}

window.addEventListener("message",async function mount(event) {
  if(event.source!==parent || !event.ports[0]) return;
  window.removeEventListener("message",mount);
  const port=event.ports[0];
  try {
    const {world,code,assets,hostInput,libraries:libraryFiles}=event.data as GameMount;
    const canvas=document.querySelector("canvas")!;
    const cursor=installGameCursor();
    const renderer=new THREE.WebGLRenderer({canvas,antialias:false,preserveDrawingBuffer:true});
    let rgbTarget:THREE.WebGLRenderTarget|undefined;
    async function captureRgb(scene:THREE.Scene,camera:THREE.Camera,{width,height}:Dimensions,offscreen=false){
      if(!offscreen && canvas.width===width && canvas.height===height){
        const rgba=new Uint8Array(width*height*4);
        const gl=renderer.getContext();
        gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
        return rgbFromBottomUp(rgba,width,height);
      }
      rgbTarget??=new THREE.WebGLRenderTarget(width,height,{colorSpace:THREE.SRGBColorSpace,samples:0});
      rgbTarget.setSize(width,height);
      const previous=renderer.getRenderTarget();
      const rgba=new Uint8Array(width*height*4);
      let read;
      try{
        renderer.setRenderTarget(rgbTarget);
        renderer.render(scene,camera);
        read=renderer.readRenderTargetPixelsAsync(rgbTarget,0,0,width,height,rgba);
      }finally{renderer.setRenderTarget(previous);}
      await read;
      return rgbFromBottomUp(rgba,width,height);
    }
    function rgbFromBottomUp(rgba:Uint8Array,width:number,height:number){
      const rgb=new Uint8Array(width*height*3);
      for(let y=0,dest=0;y<height;y++){
        let src=(height-1-y)*width*4;
        for(let x=0;x<width;x++,src+=4){
          rgb[dest++]=rgba[src];rgb[dest++]=rgba[src+1];rgb[dest++]=rgba[src+2];
        }
      }
      return rgb;
    }
    const scene=new THREE.Scene(), settings=world.camera;
    const camera=new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(settings.fovY),16/9,settings.near,settings.far);
    camera.position.fromArray(settings.position);
    camera.lookAt(...settings.target);
    const geometry=new ThreeGeometry();
    const entities=new EntityRegistry(scene);
    let cameraEpoch=0;
    let committedTick=world.tick;
    const libraries=Object.fromEntries(Object.entries(libraryFiles).map(([id,bytes])=>
      [id,new Function(new TextDecoder().decode(bytes)+"\nreturn worldLibrary")()]));
    Object.assign(globalThis,{worldLibraries:libraries});
    if(!code)throw Error("Missing published world entry");
    const module:WorldClient=new Function(code+"\nreturn worldModule.default")();
    const api={canvas,scene,camera,assets,libraries,world,checkpoint:world.checkpoint,hostInput,
      registerEntity:(entity:EntityRegistration)=>entities.register(entity),
      cameraCut:()=>{cameraEpoch++;},
      surface:(mesh:THREE.Mesh,m:WorldMaterial)=>geometry.surfaces.set(mesh,m),
      captureGeometry:(mesh:THREE.Mesh,proxy:THREE.BufferGeometry)=>geometry.proxies.set(mesh,proxy),
      viewOnly:(object:THREE.Object3D)=>{object.userData.viewOnly=true;},
      input:(value:Json)=>port.postMessage({type:"input",value})};
    const view=await module.mount(api);
    entities.bindWorld(world.entities);
    if(!view || ![view.step,view.syncScene,view.observe].every(fn=>typeof fn==="function"))
      throw Error("World entry must provide step, syncScene and observe");
    let failure:unknown;
    let work=Promise.resolve();
    let editing=false;
    let prepared:Revision|undefined;
    function discardRevision() {
      const revision=prepared;
      prepared=undefined;
      revision?.abort.abort();
      revision?.plan?.discard();
    }
    canvas.addEventListener("pointerdown",event=>{
      if(!editing)return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const box=canvas.getBoundingClientRect();
      const ndc=new THREE.Vector2(2*(event.clientX-box.x)/box.width-1,1-2*(event.clientY-box.y)/box.height);
      const ray=new THREE.Raycaster();
      ray.setFromCamera(ndc,camera);
      let entity:string|undefined;
      for(const hit of ray.intersectObjects(scene.children,true)) {
        let visible=true,id:string|undefined;
        for(let node:THREE.Object3D|null=hit.object;node;node=node.parent) {
          if(!node.visible || node.userData.viewOnly)visible=false;
          id??=node.userData.entityId;
        }
        if(visible){entity=id;break;}
      }
      port.postMessage({type:"select",entity});
    },true);
    port.onmessage=({data}:MessageEvent<GameMessage>)=>{
      if(data.type==="reset-motion"){geometry.resetMotion();return;}
      if(data.type==="mode"){
        editing=data.mode==="edit";
        cursor.setMode(hostInput && view.deviceInput?"explore":data.mode);
        return;
      }
      if(data.type==="discard-revision"){
        if(prepared?.world.revision===data.revision)discardRevision();
        return;
      }
      if(data.type==="dispose"){
        try{discardRevision();}finally{view.dispose?.();geometry.dispose();rgbTarget?.dispose();renderer.dispose();}
        return;
      }
      if(data.type==="prepare-revision"){
        const reply=(value:boolean)=>port.postMessage({id:data.id,value});
        if(!view.prepareRevision){reply(false);return;}
        // Await the client outside the tick queue so its asset preparation can overlap play.
        void (async()=>{
          discardRevision();
          const revision:Revision={
            world:data.world,
            assets:Object.fromEntries(data.assetKeys.map(key=>[key,data.assets[key]??api.assets[key]])),
            abort:new AbortController(),
          };
          prepared=revision;
          try {
            const plan=await view.prepareRevision!({
              previous:api.world,next:revision.world,assets:revision.assets,signal:revision.abort.signal,
            });
            if(prepared!==revision){plan?.discard();reply(false);return;}
            revision.plan=plan;
            if(!plan)discardRevision();
            reply(!!plan);
          } catch(error){
            if(prepared===revision)discardRevision();
            throw error;
          }
        })().catch(error=>port.postMessage({id:data.id,error:String(error)}));
        return;
      }
      work=work.then(async()=>{
        let committing:Revision|undefined;
        let previousRegistrations:ReturnType<EntityRegistry["checkpoint"]>|undefined;
        const beforeWorld=api.world,beforeAssets=api.assets;
        try {
          if(failure)throw failure;
          if(data.type==="advance"){
            try {
              let cursor=0;
              while(committedTick<data.tick){
                const tick=committedTick+1, inputs:Json[]=[];
                while(cursor<data.inputs.length && data.inputs[cursor].tick===tick){
                  const input=data.inputs[cursor++];
                  const value=input.device?view.deviceInput?.(input.value as DeviceInput):input.value;
                  if(value!==undefined)inputs.push(value);
                }
                view.step(FIXED_DT,tick,inputs);
                committedTick=tick;
              }
              if(cursor!==data.inputs.length)throw Error("Input outside submitted tick interval");
            } catch(error){failure=error;throw error;}
            port.postMessage({id:data.id,tick:committedTick,type:"advanced"});return;
          }
          if(data.type==="restore"){
            if(!view.restore || data.tick<committedTick)throw Error("Cannot restore this checkpoint");
            const result:unknown=view.restore(data.checkpoint,data.context);
            if(result!==undefined)throw Error("restore must finish synchronously");
            committedTick=data.tick;
          }
          if(committedTick!==data.tick)throw Error("Requested tick has not been committed");
          if(data.type==="save"){
            if(!data.checkpointOnly)view.syncScene();
            port.postMessage({id:data.id,tick:committedTick,type:"saved",value:{
              data:view.save?.(),state:data.checkpointOnly?undefined:view.observe(),
            }});
            return;
          }
          if(data.type==="inspect-entities"){
            view.syncScene();
            scene.updateMatrixWorld(true);
            port.postMessage({id:data.id,tick:committedTick,value:{
              tick:committedTick,revision:api.world.revision,...entities.inspect(data.entityId),
            }});
            return;
          }
          if(data.type==="commit-revision"){
            cameraEpoch++;
            if(!prepared?.plan || prepared.world.revision!==data.revision)throw Error("Revision was not prepared");
            committing=prepared;
            previousRegistrations=entities.checkpoint();
            const result:unknown=prepared.plan.commit();
            if(result!==undefined)throw Error("Revision commit must finish synchronously");
            api.world=prepared.world;
            api.assets=prepared.assets;
          }
          // Paired offline images use the capture grid; the interactive canvas still letterboxes.
          const paired=data.offline && (data.captureImages || data.channels) ? data.capture : undefined;
          const aspect=data.capture ? data.capture.width/data.capture.height : data.aspect ?? 16/9;
          const width=paired?.width ?? Math.max(1,Math.min(innerWidth,Math.round(innerHeight*aspect)));
          const height=paired?.height ?? Math.max(1,Math.round(width/aspect));
          const inspectionCamera = data.calibration && makeCalibratedCamera(data.calibration, data.capture!);
          if (!inspectionCamera) {
            if(canvas.width!==width || canvas.height!==height) renderer.setSize(width,height,!paired);
            camera.aspect=aspect;
            camera.updateProjectionMatrix();
          }
          view.syncScene();
          if (committing) entities.bindWorld(api.world.entities);
          const state=JSON.parse(JSON.stringify(view.observe())) as Snapshot;
          const active=inspectionCamera ?? (data.viewpoint ? camera.clone() : camera);
          if(data.viewpoint) {
            active.position.fromArray(data.viewpoint.position);
            active.lookAt(...data.viewpoint.target);
            active.fov=data.viewpoint.fovDegrees;
            active.updateProjectionMatrix();
          }
          if(data.type==="prewarm")await renderer.compileAsync(scene,active);
          if(renderer.getContext().isContextLost())throw Error("WebGL context lost before frame submission");
          renderer.setRenderTarget(null);
          active.updateWorldMatrix(true,false);
          if (!inspectionCamera) {
            renderer.setViewport(0,0,width,height);
            renderer.setScissorTest(false);
            renderer.render(scene,active);
          }
          const eye=active.getWorldPosition(new THREE.Vector3());
          const target=active.getWorldDirection(new THREE.Vector3()).add(eye);
          const sampledCamera={position:eye.toArray(),target:target.toArray(),fovY:THREE.MathUtils.degToRad(active.fov),
            near:active.near,far:active.far};
          const projection={view:active.matrixWorldInverse.toArray(),projection:active.projectionMatrix.toArray(),
            viewport:[0,0,width,height],coordinates:"three-rh-y-up"};
          const health={width,height,viewportDrawCalls:renderer.info.render.calls,frameAgeMs:0,status:renderer.getContext().isContextLost()?"context-lost":"ready"};
          const rgb=data.captureImages ? png(canvas) : undefined;
          // Copy metadata and transforms at submission, before readback can yield to later ticks.
          const names = data.capture && data.channels;
          const proxy = names && !data.offline && usesEntityRegistry(names) ? entities.sample(names) : undefined;
          const offlineSemantic = data.offline && names?.includes("semantic") ? entities.offlineSemantic() : undefined;
          const semanticId = proxy ? (object:THREE.Object3D) => entities.semanticId(object) : offlineSemantic?.id;
          const selected=data.capture && names ?
            geometry.readChannels(renderer,scene,active,data.capture,names.filter(isPixelChannel),semanticId) : undefined;
          const motion=data.channels?.includes("motion") && data.capture ?
            geometry.readMotion(renderer,scene,active,data.capture,data.motion,data.tick,cameraEpoch):undefined;
          const selectedRgb=data.channels?.includes("rgb") && data.capture?
            captureRgb(scene,active,data.capture,!!inspectionCamera):undefined;
          const pending=data.capture && !selected ? geometry.read(renderer,scene,active,data.capture,!!paired).then(({pixels,white})=>({
            pixels,whiteModel:paired && white ? whiteModelPng(white,paired) : undefined,
          })) : undefined;
          // Issued read commands remain valid even if a world HUD hook throws.
          void pending?.catch(()=>{});
          let image:string|undefined, firstFrame:string|undefined;
          if(data.image || data.viewpoint) {
            const copy=document.createElement("canvas");
            copy.width=data.viewpoint ? 640 : Math.min(width,640);
            copy.height=Math.max(1,Math.round(copy.width/aspect));
            const ctx=copy.getContext("2d")!;
            ctx.drawImage(canvas,0,0,copy.width,copy.height);
            const sample=ctx.getImageData(0,0,copy.width,copy.height).data;
            firstFrame=sample.some((v,i)=>i%4!==3 && Math.abs(v-sample[i%4])>3) ? "visible" :
              Math.max(sample[0],sample[1],sample[2])<3 ? "black":"background-only";
            if(!data.viewpoint) view.overlay?.(ctx,copy.width,copy.height);
            image=copy.toDataURL("image/jpeg",0.85).split(",")[1];
          }
          if(data.viewpoint) renderer.render(scene,camera);
          const committed={id:data.id,tick:data.tick,health,firstFrame,state,camera:sampledCamera,projection};
          if(committing)prepared=undefined;
          port.postMessage({...committed,type:"submitted",inspection:!!data.viewpoint || !!inspectionCamera});
          // Issued read commands reference this draw even if later ticks render before their fences resolve.
          if(selected){
            void Promise.all([selected,motion?.pixels,selectedRgb]).then(([channels,vectors,color])=>{
              if(color)channels.rgb=color;
              if(vectors)channels.motion=vectors;
              const transfer = Object.values(channels).map(bytes => bytes.buffer);
              for (const channel of Object.values(proxy?.structure ?? {})) transfer.push(channel.bytes.buffer);
              port.postMessage({...committed,image,channels, ...proxy, semanticGroups:offlineSemantic?.groups, semanticClasses:offlineSemantic?.classes,
                referenceFrame:motion?.referenceFrame,referenceTick:motion?.referenceTick},transfer);
            },error=>port.postMessage({id:data.id,error:String(error)}));
          } else if(pending) {
            void pending.then(({pixels,whiteModel})=>port.postMessage({...committed,pixels,image,rgb,whiteModel},[pixels.buffer]),
              error=>port.postMessage({id:data.id,error:String(error)}));
          } else port.postMessage({...committed,image});
        } catch(error){
          if(committing){
            api.world=beforeWorld;api.assets=beforeAssets;
            try{discardRevision();}catch(reason){error=new Error("Revision rollback failed: "+String(reason),{cause:error});}
            entities.restore(previousRegistrations!);
            entities.bindWorld(beforeWorld.entities);
          }
          port.postMessage({id:data.id,error:String(error)});
        }
      });
    };
    port.postMessage({type:"ready",restore:!!view.restore,prepareRevision:!!view.prepareRevision,deviceInput:!!view.deviceInput});
  } catch(error){port.postMessage({type:"error",error:error instanceof Error ? error.stack : String(error)});}
});
