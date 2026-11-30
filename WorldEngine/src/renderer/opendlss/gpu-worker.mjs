// Installed beside boot.mjs on the Linux WebGPU host. stdout is the frame transport.
import {createInterface} from 'node:readline';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inflateSync, deflateSync} from 'node:zlib';

console.log = console.error;
const {repoImport,portRoot} = await import('./boot.mjs');
const {Network} = await repoImport('src/network.js');
const {readBack} = await repoImport('src/gpu.js');
const {f16Bits,f16ToNumber} = await repoImport('src/numerics.js');
const weights = pathToFileURL(resolve('../models/nr-310.8.0')).href;

// Adapt the upstream HDR demo to WorldSplice's already display-encoded source.
// Keep the unstyled half-float feedback separate from the published Cinematic output.
function adaptFrame(source) {
  function replaceOnce(from,to) {
    if (source.split(from).length !== 2) throw Error('Unexpected upstream frame shader: '+from);
    source=source.replace(from,to);
  }
  const start=source.indexOf('fn proxy_component('), end=source.indexOf('\n}',start);
  if(start<0 || end<start) throw Error('Missing display proxy');
  source=source.slice(0,start)+`fn proxy_component(v:f32) -> f32 { return v; }
fn valid_history(x:u32,y:u32) -> bool {
  return params.history_valid != 0u && motion[y*params.valid_width+x] != 0x7e007e00u;
}
fn mirror(i:u32,n:u32) -> u32 {
  if(n<=1u){return 0u;}
  let period=2u*(n-1u); let p=i%period; return min(p,period-p);
}`+source.slice(end+2);
  for(const [axis,size] of [['x','width'],['y','height']]){
    const n='params.valid_'+size, i='id.'+axis;
    replaceOnce('select(2u * '+n+' - '+i+' - 2u, '+i+', '+i+' < '+n+')','mirror('+i+','+n+')');
  }
  replaceOnce('if (params.history_valid != 0u) {\n    let h', 'if (valid_history(source_x,source_y)) {\n    let h');
  replaceOnce('if (params.history_valid != 0u)', 'if (valid_history(id.x,id.y))');
  const cut=source.indexOf('  // Back out of code space');
  if(cut<0) throw Error('Missing published output');
  return source.slice(0,cut)+'  image[pixel*2u]=pack2x16float(published.rg);\n  image[pixel*2u+1u]=pack2x16float(vec2<f32>(published.b,1.0));\n}';
}
const shader=adaptFrame(await readFile(resolve(portRoot,'shaders/frame.wgsl'),'utf8'));
const shaderUrl='file:///worldsplice-live-frame.wgsl';
const load=globalThis.fetch;
globalThis.fetch=(url,...args)=>String(url)===shaderUrl ? Promise.resolve(new Response(shader)) : load(url,...args);
const encode=Uint16Array.from({length:256},(_,i)=>f16Bits(i/255));
const decode=Uint8ClampedArray.from({length:65536},(_,i)=>255*f16ToNumber(i));

async function build(width,height) {
  const count=width*height;
  let scene,motion,previous,next,image,pre,post,params;
  const net=await Network.create({weights,width,height,
    extraShaders:[{path:shaderUrl,entryPoints:['input_features','compose']}],
    before(net){
      const U=GPUBufferUsage;
      const buffer=(label,size,usage)=>net.device.createBuffer({label,size,usage:U.STORAGE|usage});
      scene=buffer('frame RGB',count*8,U.COPY_DST);
      motion=buffer('normalized motion',count*4,U.COPY_DST);
      previous=buffer('last history',count*8,U.COPY_DST);
      next=buffer('new history',count*8,U.COPY_SRC);
      image=buffer('published RGB',count*8,U.COPY_SRC);
      const g=net.geometry;
      params=new Uint32Array(18);
      params.set([g.fullWidth,g.fullHeight,width,height,0,0,1,width]);
      // paper white, style, tone, structure, skin, auto mask, blend, intensity, color
      new Float32Array(params.buffer).set([1,2,2,2,-1,0,net.model.blendScale(),1,1],8);
      net.recorder.pass('input_features',{1:scene,2:previous,4:motion,5:net.features.buffer},params,
        [Math.ceil(g.fullWidth/8),Math.ceil(g.fullHeight/8)],'capture');
      pre=net.recorder.passes.at(-1).index;
    },
    after(net){
      net.recorder.pass('compose',{1:scene,2:previous,3:net.graph.head.buffer,4:motion,6:next,7:image},params,
        [Math.ceil(width/8),Math.ceil(height/8)],'publish');
      post=net.recorder.passes.at(-1).index;
    }});
  const rgba=new Uint16Array(count*4), uv=new Uint16Array(count*2);
  const device=net.device;
  return {width,height,close(){for(const b of [scene,motion,previous,next,image]) b.destroy(); net.destroy();},
    async render(raw,hasHistory){
      const flow=new DataView(raw.buffer,raw.byteOffset+count*3,count*8);
      for(let i=0;i<count;i++){
        rgba[4*i]=encode[raw[3*i]];rgba[4*i+1]=encode[raw[3*i+1]];rgba[4*i+2]=encode[raw[3*i+2]];rgba[4*i+3]=0x3c00;
        const dx=flow.getFloat32(i*8,true),dy=flow.getFloat32(i*8+4,true);
        const x=i%width+dx,y=Math.floor(i/width)+dy;
        const valid=x>=0 && x<=width-1 && y>=0 && y<=height-1;
        uv[i*2]=valid?f16Bits(dx/width):0x7e00;
        uv[i*2+1]=valid?f16Bits(dy/height):0x7e00;
      }
      params[5]=Number(hasHistory);
      const q=device.queue;
      q.writeBuffer(scene,0,rgba);q.writeBuffer(motion,0,uv);
      for(const id of [pre,post]) q.writeBuffer(net.recorder.paramsBuffer,id*256,params);
      await net.run();
      const cmd=device.createCommandEncoder();
      cmd.copyBufferToBuffer(next,0,previous,0,next.size);q.submit([cmd.finish()]);
      const result=new Uint16Array(await readBack(device,image,count*8));
      const rgb=Buffer.allocUnsafe(count*3);
      for(let i=0;i<count;i++) for(let c=0;c<3;c++) rgb[3*i+c]=decode[result[4*i+c]];
      return rgb;
    }};
}

let graph;
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  const {width,height,history,data}=JSON.parse(line);
  if(!Number.isInteger(width)||!Number.isInteger(height)||Math.min(width,height)<1||
     Math.max(width,height)>4096||width*height>1048576) throw Error('Invalid capture dimensions');
  const bytes=width*height*11, raw=inflateSync(Buffer.from(data,'base64'),{maxOutputLength:bytes});
  if(raw.length!==bytes)throw Error('Invalid capture payload');
  const rebuild=graph?.width!==width || graph?.height!==height;
  if(rebuild){ graph?.close(); graph=await build(width,height); }
  const rgb=await graph.render(raw,history && !rebuild);
  process.stdout.write(deflateSync(rgb,{level:1}).toString('base64')+'\n');
}
graph?.close();
