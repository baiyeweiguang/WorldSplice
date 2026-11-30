import {parentPort} from "node:worker_threads";
import lz4 from "lz4js";

// Provisional Flash mapping: linear near-to-far gray and WorldSplice world normals.
export function toAlayaPixels(pixels) {
  const stride=pixels.length/5;
  for(let i=0;i<stride;i+=3){
    const d=stride+i;
    if(pixels[d+2]===0){
      pixels.fill(255,d,d+3);
      pixels.set([127,127,0],3*stride+i);
      pixels.fill(0,4*stride+i,4*stride+i+3);
    }else{
      const gray=Math.round((pixels[d]*256+pixels[d+1])/257);
      pixels.fill(gray,d,d+3);
    }
  }
  return pixels;
}
parentPort?.on("message",({pixels,...stamp})=>{
  const payload=lz4.compress(toAlayaPixels(pixels));
  parentPort.postMessage({payload,...stamp},[payload.buffer]);
});
