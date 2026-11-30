import * as T from "three";
import {ThreeMotion,motionPixels} from "./three-motion.ts";
import type {GameDraw} from "./game-messages.ts";
import { packGeometryPixels } from "../gbuffer-pixels.ts";
import { channelComponents, type Channel, type ChannelPixels } from "../capture-channels.ts";
import {PLANES,type Dimensions} from "../gbuffer.ts";
import type { WorldMaterial } from "../world/state.ts";

const vertexShader = `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
out vec3 captureNormal;
out float captureDepth;
void main() {
  #include <morphinstance_vertex>
  #include <beginnormal_vertex>
  #include <morphnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  captureNormal = transpose(mat3(viewMatrix)) * transformedNormal;
  captureDepth = -mvPosition.z;
}`;

const fragmentShader = `
precision highp float;
in vec3 captureNormal;
in float captureDepth;
uniform vec3 albedo;
uniform vec2 surface;
uniform vec2 clipPlanes;
layout(location=0) out vec4 colorCoverage;
layout(location=1) out vec4 worldNormal;
layout(location=2) out vec4 depthSurface;
#ifdef WHITE_MODEL
  layout(location=3) out vec4 whiteModel;
#endif
void main() {
  float q = floor(clamp((captureDepth-clipPlanes.x)/(clipPlanes.y-clipPlanes.x), 0., 1.) * 65535. + 0.5);
  colorCoverage = vec4(albedo, 1.);
  vec3 normal = normalize(captureNormal);
  #ifdef DOUBLE_SIDED
    if (!gl_FrontFacing) normal = -normal;
  #endif
  worldNormal = vec4(normal*0.5+0.5, 1.);
  depthSurface = vec4(floor(q/256.)/255., mod(q,256.)/255., surface);
  #ifdef WHITE_MODEL
    float diffuse = dot(captureNormal, captureNormal) > 0. ?
      max(dot(normal, normalize(vec3(0.37, 0.85, 0.37))), 0.) : 0.;
    float light = 0.56 + 0.44 * diffuse;
    whiteModel = vec4(vec3(light), 1.);
  #endif
}`;

function selectedFragment(names:readonly Channel[]) {
  const values:Partial<Record<Channel,string>>={
    albedo:"vec4(albedo,1.)",depth:"vec4(floor(q/256.)/255.,mod(q,256.)/255.,1.,1.)",
    normal:"vec4(n*.5+.5,1.)",metallic:"vec4(surface.x,0.,0.,1.)",
    roughness:"vec4(surface.y,0.,0.,1.)",semantic:"vec4(floor(groupId/256.),mod(groupId,256.),0.,255.)/255.",
    whiteModel:"vec4(vec3(.56+.44*diffuse),1.)",
  };
  return `precision highp float;
    in vec3 captureNormal;
    in float captureDepth;
    uniform vec3 albedo;
    uniform vec2 surface,clipPlanes;
    uniform float groupId;
    ${names.map((_,i)=>"layout(location="+i+") out vec4 out"+i+";").join("\n")}
    void main(){
      vec3 n=normalize(captureNormal);
      #ifdef DOUBLE_SIDED
      if(!gl_FrontFacing)n=-n;
      #endif
      float diffuse=dot(captureNormal,captureNormal)>0.?max(dot(n,normalize(vec3(.37,.85,.37))),0.):0.;
      float q=floor(clamp((captureDepth-clipPlanes.x)/(clipPlanes.y-clipPlanes.x),0.,1.)*65535.+.5);
      ${names.map((name,i)=>"out"+i+"="+values[name]+";").join("\n")}
    }`;
}

function captureTarget(count:number) {
  return new T.WebGLRenderTarget(1, 1, { count, samples:0, depthBuffer:true,
    type:T.UnsignedByteType, format:T.RGBAFormat, minFilter:T.NearestFilter, magFilter:T.NearestFilter });
}

/** The host owns the data pass. Workspace materials declare geometry constants in sRGB. */
export class ThreeGeometry {
  private readonly motion=new ThreeMotion();
  private motionTarget?:T.WebGLRenderTarget;
  resetMotion(){this.motion.dispose();}
  readMotion(renderer:T.WebGLRenderer,scene:T.Scene,camera:T.PerspectiveCamera,size:Dimensions,
    request:GameDraw["motion"],tick:number,cut:number){
    if(!request){
      const values=new Float32Array(size.width*size.height*2).fill(NaN);
      return {referenceFrame:null,referenceTick:null,pixels:Promise.resolve(new Uint8Array(values.buffer))};
    }
    const {material,referenceFrame,referenceTick}=this.motion.sample(scene,camera,size,request,tick,cut,
      this.proxies,renderer.capabilities.maxTextureSize);
    const target=this.motionTarget??=captureTarget(2);
    target.setSize(size.width,size.height);
    const pixels=this.draw(renderer,scene,camera,size,target,material).then(bytes=>motionPixels(bytes,size));
    return {referenceFrame,referenceTick,pixels};
  }
  private readonly channelTargets=new Map<number,T.WebGLRenderTarget>();
  private readonly channelShaders=new Map<string,WeakMap<T.Material,T.ShaderMaterial>>();
  private groupIds=new Map<string,number>();
  semanticGroups: string[]=[];

  setGroups(scene:T.Scene,entities:readonly {id:string}[]) {
    const keys=new Set(entities.map(entity=>entity.id));
    scene.traverse(object=>{
      const group=object.userData.semanticGroup;
      if(typeof group==="string" && group)keys.add(group);
      const entity=object.userData.entityId;
      if(typeof entity==="string" && entity)keys.add(entity);
    });
    if(keys.size>65534)throw Error("Semantic groups exceed uint16 capacity");
    this.semanticGroups=[...keys].sort();
    this.groupIds=new Map(this.semanticGroups.map((key,index)=>[key,index+2]));
  }

  private semanticId(mesh:T.Object3D) {
    for(let node:T.Object3D|null=mesh;node;node=node.parent){
      const key=node.userData.semanticGroup??node.userData.entityId;
      if(typeof key==="string")return this.groupIds.get(key)??1;
    }
    return 1;
  }
  private readonly target=captureTarget(3);
  private whiteTarget?:T.WebGLRenderTarget;
  readonly proxies=new WeakMap<T.Mesh,T.BufferGeometry>();
  readonly surfaces = new WeakMap<T.Mesh, WorldMaterial>();
  private readonly shaders = new WeakMap<T.Material, T.ShaderMaterial>();
  private readonly whiteShaders = new WeakMap<T.Material, T.ShaderMaterial>();

  private shader(source:T.Material, camera:T.PerspectiveCamera, whiteModel:boolean,channels?:Channel[]) {
    let cache=whiteModel?this.whiteShaders:this.shaders;
    if(channels){
      const key=channels.join(",");
      if(!this.channelShaders.has(key))this.channelShaders.set(key,new WeakMap());
      cache=this.channelShaders.get(key)!;
    }
    let shader=cache.get(source);
    if (!shader) {
      shader=new T.ShaderMaterial({ glslVersion:T.GLSL3, vertexShader, fragmentShader:channels?selectedFragment(channels):fragmentShader,
        defines:whiteModel?{WHITE_MODEL:1}:undefined,
        uniforms:{albedo:{value:new T.Color()},surface:{value:new T.Vector2()},clipPlanes:{value:new T.Vector2()},groupId:{value:1}} });
      cache.set(source,shader);
      source.addEventListener("dispose",()=>shader!.dispose());
    }
    shader.side=source.side;
    shader.visible=source.visible;
    // Each object can declare different constants even when its display material is shared.
    shader.onBeforeRender=(_renderer,_scene,_camera,_geometry,object)=>{
      const override=this.surfaces.get(object as T.Mesh);
      const m=source as T.MeshStandardMaterial;
      const u=shader.uniforms;
      if(channels?.includes("semantic"))u.groupId.value=this.semanticId(object);
      if(override) u.albedo.value.fromArray(override.albedo);
      else u.albedo.value.copy(m.color ?? new T.Color(1,1,1)).convertLinearToSRGB();
      u.surface.value.set(override?.metallic ?? m.metalness ?? 0, override?.roughness ?? m.roughness ?? 1);
      u.clipPlanes.value.set(camera.near,camera.far);
      shader.uniformsNeedUpdate=true;
    };
    return shader;
  }

  async readChannels(renderer:T.WebGLRenderer,scene:T.Scene,camera:T.PerspectiveCamera,size:Dimensions,selection:Channel[]) {
    const names=selection.filter(name=>name!=="rgb" && name!=="motion");
    const pixels:ChannelPixels={};
    if(names.length===PLANES.length && PLANES.every(name=>selection.includes(name))){
      // The existing five-plane layout fits in a single three-attachment draw.
      const {pixels:packed}=await this.read(renderer,scene,camera,size);
      const count=size.width*size.height, stride=count*3;
      for(const [index,name] of PLANES.entries()){
        const start=index*stride;
        if(channelComponents[name]===3)pixels[name]=packed.slice(start,start+stride);
        else{
          const scalar=new Uint8Array(count);
          for(let i=0;i<count;i++)scalar[i]=packed[start+3*i];
          pixels[name]=scalar;
        }
      }
      return pixels;
    }
    const batches:Promise<void>[]=[];
    // Submit every batch before yielding so all attachments belong to the same tick.
    for(let start=0;start<names.length;start+=4){
      const batch=names.slice(start,start+4);
      let target=this.channelTargets.get(batch.length);
      if(!target){target=captureTarget(batch.length);this.channelTargets.set(batch.length,target);}
      target.setSize(size.width,size.height);
      batches.push(this.draw(renderer,scene,camera,size,target,source=>this.shader(source,camera,false,batch)).then(buffers=>{
        batch.forEach((name,index)=>{
          const src=buffers[index], components=channelComponents[name];
          const out=new Uint8Array(size.width*size.height*components);
          for(let y=0;y<size.height;y++)for(let x=0;x<size.width;x++){
            const i=((size.height-1-y)*size.width+x)*4, j=(y*size.width+x)*components;
            for(let c=0;c<components;c++)out[j+c]=src[i+c];
            if(src[i+3]===0){
              if(name==="depth")out[j]=out[j+1]=255;
              if(name==="roughness")out[j]=255;
            }
          }
          pixels[name]=out;
        });
      }));
    }
    await Promise.all(batches);
    return pixels;
  }

  async read(renderer:T.WebGLRenderer, scene:T.Scene, camera:T.PerspectiveCamera, size:Dimensions, whiteModel=false) {
    const {width,height}=size;
    const target=whiteModel?(this.whiteTarget??=captureTarget(4)):this.target;
    target.setSize(width,height);
    const [albedo,normal,depth,white]=await this.draw(renderer,scene,camera,size,target,source=>this.shader(source,camera,whiteModel));
    return {pixels:packGeometryPixels(size,[albedo,normal,depth]),white};
  }

  private async draw(renderer:T.WebGLRenderer,scene:T.Scene,camera:T.PerspectiveCamera,{width,height}:Dimensions,
    target:T.WebGLRenderTarget,material:(source:T.Material)=>T.ShaderMaterial) {
    const previous=renderer.getRenderTarget(), background=scene.background;
    const override=scene.overrideMaterial;
    const color=renderer.getClearColor(new T.Color()), alpha=renderer.getClearAlpha();
    const gl=renderer.getContext(), dither=gl.isEnabled(gl.DITHER);
    const materials=new Map<T.Mesh,T.Material|T.Material[]>(), hidden:T.Object3D[]=[];
    const replaced=new Map<T.Mesh,T.BufferGeometry>();
    let reads:Promise<Uint8Array<ArrayBuffer>[]>;
    try {
      scene.traverseVisible(object=>{
        if(object.userData.viewOnly || object instanceof T.Line || object instanceof T.Points || object instanceof T.Sprite) {
          object.visible=false; hidden.push(object); return;
        }
        if(!(object instanceof T.Mesh)) return;
        const proxy=this.proxies.get(object);
        if(proxy){replaced.set(object,object.geometry);object.geometry=proxy;}
        const source=object.material;
        materials.set(object,source);
        object.material=Array.isArray(source) ? source.map(material) : material(source);
      });
      scene.background=null;
      scene.overrideMaterial=null;
      renderer.setClearColor(0,0);
      gl.disable(gl.DITHER);
      renderer.setRenderTarget(target);
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)
        throw Error("Incomplete G-buffer framebuffer");
      renderer.clear();
      renderer.render(scene,camera);
      const attachment=(index:number)=>renderer.readRenderTargetPixelsAsync(target,0,0,width,height,
        new Uint8Array(width*height*4),undefined,index) as Promise<Uint8Array<ArrayBuffer>>;
      reads=Promise.all(target.textures.map((_,index)=>attachment(index)));
    } finally {
      for(const [mesh,geometry] of replaced)mesh.geometry=geometry;
      for(const [mesh,material] of materials) mesh.material=material;
      for(const object of hidden) object.visible=true;
      scene.background=background;
      scene.overrideMaterial=override;
      renderer.setRenderTarget(previous);
      renderer.setClearColor(color,alpha);
      if(dither) gl.enable(gl.DITHER);
    }
    const buffers=await reads;
    if(gl.isContextLost())throw Error("WebGL context lost during G-buffer readback");
    return buffers;
  }

  dispose() {
    this.resetMotion();this.motionTarget?.dispose();
    for(const target of this.channelTargets.values())target.dispose();
    this.target.dispose();
    this.whiteTarget?.dispose();
  }
}

