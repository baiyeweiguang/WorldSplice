import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import type { Plugin, ViteDevServer } from "vite";

function source() {
  return build({entryPoints:[fileURLToPath(new URL("../game-frame.ts",import.meta.url))],
    nodePaths:[fileURLToPath(new URL("../../../node_modules",import.meta.url))],
    bundle:true,format:"iife",platform:"browser",target:"es2022",minify:true,write:false,logLevel:"silent"})
    .then(result=>result.outputFiles[0].text);
}
/** Serve the same isolated frame runtime in the preview, offline capture and production build. */
export function serveGameRuntime(server:ViteDevServer) {
    server.middlewares.use("/world-game-runtime.js",(_req,res,next)=>{
      void source().then(js=>{res.setHeader("Content-Type","text/javascript");res.setHeader("Cache-Control","no-store");res.end(js);},next);
    });
}
export function gameRuntime(): Plugin {
  return {name:"world-game-runtime",async generateBundle() {
    this.emitFile({type:"asset",fileName:"world-game-runtime.js",source:await source()});
  }};
}
