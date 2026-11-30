import * as T from "three";
import type {Dimensions} from "../gbuffer.ts";
import type {GameDraw} from "./game-messages.ts";

const vertexShader = `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
uniform mat4 previousModelView, previousProjection;
uniform bool historyValid;
#ifdef USE_INSTANCING
uniform highp sampler2D previousInstances;
uniform int previousCount;
#endif
out vec4 currentClip, previousClip;
void main(){
  #include <morphinstance_vertex>
  #include <skinbase_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  currentClip=gl_Position;
  previousClip=vec4(0.);
  if(historyValid){
    vec4 p=vec4(position,1.);
    #ifdef USE_INSTANCING
    if(gl_InstanceID>=previousCount)return;
    int perRow=textureSize(previousInstances,0).x/4;
    ivec2 uv=ivec2((gl_InstanceID%perRow)*4,gl_InstanceID/perRow);
    p=mat4(texelFetch(previousInstances,uv,0),texelFetch(previousInstances,uv+ivec2(1,0),0),
           texelFetch(previousInstances,uv+ivec2(2,0),0),texelFetch(previousInstances,uv+ivec2(3,0),0))*p;
    #endif
    previousClip=previousProjection*(previousModelView*p);
  }
}`;
const fragmentShader = `
precision highp float;
precision highp int;
in vec4 currentClip, previousClip;
uniform vec2 pixelScale;
layout(location=0) out vec4 xBytes;
layout(location=1) out vec4 yBytes;
vec4 bytes(float v){
  uint bits=floatBitsToUint(v)^0x7fc00000u;
  return vec4(uvec4(bits,bits>>8,bits>>16,bits>>24)&255u)/255.;
}
void main(){
  xBytes=yBytes=vec4(0.);
  if(previousClip.w<=0. || any(greaterThan(abs(previousClip.xyz),vec3(previousClip.w))))return;
  vec2 delta=(previousClip.xy/previousClip.w-currentClip.xy/currentClip.w)*pixelScale;
  xBytes=bytes(delta.x); yBytes=bytes(delta.y);
}`;

function matrices(mesh:T.InstancedMesh,maxSize:number){
  const columns=Math.min(Math.floor(maxSize/4),Math.max(1,mesh.count));
  const rows=Math.max(1,Math.ceil(mesh.count/columns));
  if(rows>maxSize)throw Error("Too many instance transforms for motion history");
  const data=new Float32Array(rows*columns*16);
  data.set(mesh.instanceMatrix.array.subarray(0,mesh.count*16));
  const texture=new T.DataTexture(data,columns*4,rows,T.RGBAFormat,T.FloatType);
  texture.needsUpdate=true;
  return texture;
}
function version(attribute:T.BufferAttribute|T.InterleavedBufferAttribute|undefined){
  return attribute && ("data" in attribute?attribute.data.version:attribute.version);
}
function pose(mesh:T.Mesh,geometry:T.BufferGeometry,view:T.Matrix4,maxSize:number){
  const position=geometry.getAttribute("position"), index=geometry.index;
  return {geometry,position,positionVersion:version(position),index,indexVersion:index?.version,
    modelView:new T.Matrix4().multiplyMatrices(view,mesh.matrixWorld),
    count:mesh instanceof T.InstancedMesh?mesh.count:0,
    instances:mesh instanceof T.InstancedMesh?matrices(mesh,maxSize):undefined};
}
type Snapshot={stream:string;frame:number;tick:number;cut:number;width:number;height:number;
  projection:T.Matrix4;objects:Map<T.Mesh,ReturnType<typeof pose>>};

/** Keep the last confirmed reference and a candidate. A skipped publish never advances history. */
export class ThreeMotion {
  private snapshots:Snapshot[]=[];
  private shaders=new WeakMap<T.Material,T.ShaderMaterial>();
  private release(snapshot:Snapshot){for(const obj of snapshot.objects.values())obj.instances?.dispose();}
  dispose(){for(const s of this.snapshots)this.release(s);this.snapshots=[];}
  sample(scene:T.Scene,camera:T.PerspectiveCamera,size:Dimensions,request:NonNullable<GameDraw["motion"]>,
    tick:number,cut:number,proxies:WeakMap<T.Mesh,T.BufferGeometry>,maxSize:number){
    const prev=this.snapshots.find(s=>s.stream===request.stream && s.frame===request.reference &&
      s.cut===cut && s.width===size.width && s.height===size.height);
    for(const s of this.snapshots)if(s!==prev)this.release(s);
    const curr:Snapshot={...size,stream:request.stream,frame:request.frame,tick,cut,
      projection:camera.projectionMatrix.clone(),objects:new Map()};
    this.snapshots=prev?[prev,curr]:[curr];
    scene.traverseVisible(obj=>{
      if(obj instanceof T.Mesh)curr.objects.set(obj,pose(obj,proxies.get(obj)??obj.geometry,camera.matrixWorldInverse,maxSize));
    });
    const material=(source:T.Material)=>{
      let shader=this.shaders.get(source);
      if(!shader){
        shader=new T.ShaderMaterial({glslVersion:T.GLSL3,vertexShader,fragmentShader,uniforms:{
          historyValid:{value:false},previousModelView:{value:new T.Matrix4()},previousProjection:{value:new T.Matrix4()},
          previousInstances:{value:null},previousCount:{value:0},pixelScale:{value:new T.Vector2()}}});
        this.shaders.set(source,shader);
        source.addEventListener("dispose",()=>shader!.dispose());
      }
      shader.side=source.side;shader.visible=source.visible;
      shader.onBeforeRender=(_r,_s,_c,_g,obj)=>{
        const mesh=obj as T.Mesh,before=prev?.objects.get(mesh),now=curr.objects.get(mesh);
        const u=shader!.uniforms;
        u.historyValid.value=!!before && !!now && before.geometry===now.geometry && before.position===now.position &&
          before.positionVersion===now.positionVersion && before.index===now.index && before.indexVersion===now.indexVersion &&
          !(mesh instanceof T.SkinnedMesh || mesh instanceof T.BatchedMesh || mesh.morphTargetInfluences?.length ||
            now.geometry.morphAttributes.position?.length || source instanceof T.ShaderMaterial ||
            (source as T.MeshStandardMaterial).displacementMap || source.onBeforeCompile!==T.Material.prototype.onBeforeCompile);
        if(prev && before){
          u.previousProjection.value=prev.projection;u.previousModelView.value=before.modelView;
        }
        u.previousInstances.value=before?.instances??null;u.previousCount.value=before?.count??0;
        u.pixelScale.value.set(size.width/2,-size.height/2);
        shader!.uniformsNeedUpdate=true;
      };
      return shader;
    };
    return {material,referenceFrame:prev?.frame??null,referenceTick:prev?.tick??null};
  }
}

export function motionPixels([xs,ys]:Uint8Array[],{width,height}:Dimensions){
  const out=new Uint8Array(width*height*8);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=((height-1-y)*width+x)*4, j=(y*width+x)*8;
    // Invert the shader's XOR mask: cleared background becomes canonical little-endian NaN.
    out[j]=xs[i];out[j+1]=xs[i+1];out[j+2]=xs[i+2]^192;out[j+3]=xs[i+3]^127;
    out[j+4]=ys[i];out[j+5]=ys[i+1];out[j+6]=ys[i+2]^192;out[j+7]=ys[i+3]^127;
  }
  return out;
}
