import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const path = name => fileURLToPath(new URL(name,import.meta.url));
await mkdir(path("./vendor/"),{recursive:true});
await build({entryPoints:[path("./presets/rapier/index.ts")],outfile:path("./vendor/physics.js"),
 bundle:true,platform:"browser",target:"es2022",format:"iife",globalName:"worldLibrary",minify:true});
await copyFile(fileURLToPath(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")),path("./vendor/quickjs.wasm"));
