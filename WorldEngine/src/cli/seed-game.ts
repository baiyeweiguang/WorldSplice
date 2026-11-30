import { constants,cp,copyFile,lstat,mkdir,readdir,stat,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {buildWorldModules} from "../world/module-build.ts";
import type {WorldState} from "../world/state.ts";

/** Finish the editable workspace layout without replacing user-owned files. */
export async function scaffoldStarterWorkspace(workspace:string, worldId:string) {
  for(const name of ["game","assets","output"]) {
    const directory=join(workspace,name);
    await mkdir(directory,{recursive:true});
    if(!(await lstat(directory)).isDirectory()) throw Error("Invalid workspace directory: "+name);
  }
  const create=async(name:string,write:(path:string)=>Promise<void>)=>{
    const path=join(workspace,name);
    try { await write(path); }
    catch(error) {
      if((error as NodeJS.ErrnoException).code!=="EEXIST" || !(await lstat(path)).isFile())throw error;
    }
  };
  await create("WORLD.md",path=>writeFile(path,`# ${worldId}\n\n## Design Goals\n\nDescribe the intended world and its acceptance scenarios here.\n`,{flag:"wx"}));
  await create("state.md",path=>writeFile(path,"# World Memory\n\n## Overview\n\n## Entities\n\n## Systems\n\n## Architecture\n\n## Notes\n",{flag:"wx"}));
  await create("assets/registry.json",path=>writeFile(path,"{}\n",{flag:"wx"}));
  await create("game/world-sdk.d.ts",path=>copyFile(fileURLToPath(new URL("../world/module-sdk.d.ts",import.meta.url)),path,constants.COPYFILE_EXCL));
}

/** Install a private editable copy of the starter and freeze its two entry points at revision zero. */
export async function seedGame(workspace:string, world:WorldState, templateName:"starter"|"falling-ball"="starter") {
  const template=fileURLToPath(new URL("../../../WorldGame/",import.meta.url));
  const target=join(workspace,"game");
  await mkdir(target,{recursive:true});
  if(!(await lstat(target)).isDirectory()) throw Error("Invalid game directory");
  if(await stat(join(target,"client.ts")).then(()=>true,e=>{if(e.code!=="ENOENT")throw e;return false;})) {
    const seeded=await buildWorldModules(workspace,world,["game/client.ts"]);
    return {...seeded,revision:0};
  }
  if(templateName==="falling-ball"){
    await copyFile(join(template,"templates","falling-ball","client.ts"),join(target,"client.ts"),constants.COPYFILE_EXCL);
    const seeded=await buildWorldModules(workspace,{...world,entities:[]},["game/client.ts"]);
    return {...seeded,revision:0};
  }
  // Copy the editable preset sources and their lock so a world can rebuild its own physics library.
  for(const name of ["vendor","presets","build-preset.mjs","package-lock.json"]){
    await cp(join(template,name),join(target,name),{recursive:true,force:false});
  }
  for(const name of await readdir(template)) {
    if(!name.endsWith(".ts") && name!=="package.json" && name!=="runtime.json")continue;
    const dest=join(target,name);
    try { await copyFile(join(template,name),dest,constants.COPYFILE_EXCL); }
    catch(error) {
      if((error as NodeJS.ErrnoException).code!=="EEXIST" || !(await lstat(dest)).isFile())throw error;
    }
  }
  const seeded=await buildWorldModules(workspace,world,["game/simulation.ts","game/client.ts"]);
  return {...seeded,revision:0};
}
