import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {once} from "node:events";
import lz4 from "lz4js";
import {WebSocketServer} from "ws";

// Transport-only peer: never substitutes an image for a diffusion model result.
export async function localAlayaPeer(){
  const server=new WebSocketServer({host:"127.0.0.1",port:0,perMessageDeflate:false});
  await once(server,"listening");
  const frames=[];
  server.on("connection",socket=>{
    let pending=[],last,seq=0,source;
    const json=msg=>socket.send(JSON.stringify({jsonrpc:"2.0",...msg}));
    const pull=()=>{
      if(socket.readyState!==socket.OPEN || frames.length>=29)return;
      const id="pull-"+ ++seq;
      json({id,method:"window.get",params:{session_id:"local",epoch:"1",request_id:id,window_id:String(seq),
        phase:last?"resumed":"initial",count:last?16:13,after_frame_id:last?.frame_id??null,
        after_timestamp_ns:last?.timestamp_ns??null,sampling:"latest-uniform",max_span_ms:0,width:832,height:448,
        format:"uint8[5,448,832,3]",compression:"lz4-frame"}});
    };
    socket.on("message",(data,binary)=>{
      if(binary){
        const f=pending.shift();
        assert.equal(data.length,f.payload_bytes);
        const raw=lz4.decompress(data,832*448*15);
        frames.push({source,id:Number(f.frame_id),digest:createHash("sha256").update(raw).digest("hex")});
        if(!pending.length){last=f;pull();}
        return;
      }
      const msg=JSON.parse(data);
      if(msg.method==="session.open"){
        assert.equal(msg.params.width,832);assert.equal(msg.params.height,448);
        source=msg.params.source_session_id;
        json({id:msg.id,result:{session_id:"local",epoch:"1"}});pull();
      }else if(msg.error){
        assert.equal(msg.error.code,-32004);setTimeout(pull,50);
      }else{
        assert.equal(msg.result.source_session_id,source);
        pending=msg.result.frames;assert.equal(pending.length,last?16:13);
      }
    });
  });
  return {frames,url:"ws://127.0.0.1:"+server.address().port+"/v1/stream",async close(){
    for(const s of server.clients)s.terminate();await new Promise(r=>server.close(r));
  }};
}
