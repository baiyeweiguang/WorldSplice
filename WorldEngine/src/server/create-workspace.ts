import {modelEnvironment} from "./model-profile.ts";
import {folderError} from "../world/folder-name.ts";
import { resources } from "./paths.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { referencePrompt, type PreparedReference } from "./reference-request.ts";
import { cp, mkdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { initializeWorldSession, prepareWorldForChat } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";
import { writeJson } from "../cli/files.ts";
import { recordsRoot } from "../world-library.ts";
import { piSdkUrl } from "./pi-sdk.ts";

/** Allocate the directory before Pi starts. The command itself only sees its cwd. */
export async function createWorld(project:string, input:{folderName?:string;description:string;reference?:PreparedReference}, signal:AbortSignal, parent: string, opening: "chat" | "terminal") {
  const records=recordsRoot(project,parent);
  if(input.folderName!==undefined){if(folderError(input.folderName))throw Error("世界文件夹名称无效。");}
  else await mkdir(parent,{recursive:true});
  await mkdir(records,{recursive:true});
  const slug=input.description.toLowerCase().replace(/[^a-z0-9]+/g,"-").slice(0,40).replace(/^-+|-+$/g,"");
  const base=slug && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(slug) ? slug : "world-"+randomUUID().slice(0,8);
  let id=input.folderName??base;
  for(let i=2;;i++) {
    try {
      await mkdir(join(parent,id));
      try { await mkdir(join(records,id)); }
      catch(error) { await rmdir(join(parent,id)); throw error; }
      break;
    } catch(error) { if ((error as NodeJS.ErrnoException).code!=="EEXIST") throw error; if(input.folderName)throw Error("世界文件夹或同名工作区记录已存在，请返回并更改名称。"); id=base+"-"+i; }
  }
  const cwd=join(parent,id);
  try {
    await setupTools(project,parent,id,join(records,id),signal,true);
    Object.assign(process.env,modelEnvironment());
    const sdkPath = join(resources(project), "WorldAgent/pi/packages/coding-agent/dist/bundle/index.js");
    const sdk = await import(await piSdkUrl(sdkPath)) as {
      prepareWorldForChat: typeof prepareWorldForChat;
      initializeWorldSession: typeof initializeWorldSession;
    };
    const info = join(records, id);
    const sessions = join(info, "sessions");
    const result = opening === "chat"
      ? await sdk.prepareWorldForChat(cwd, input.description, sessions, signal)
      : await sdk.initializeWorldSession(cwd, input.description, join(project, "harness-data/bin/WorkspaceRunner.exe"),
        sessions, await readFile(join(info, "runtime.txt"), "utf8"), AbortSignal.any([signal, AbortSignal.timeout(1080000)]));
    let prompt = result.openingPrompt;
    if (input.reference) {
      const destination = join(cwd, "output", "observations", input.reference.id);
      await cp(input.reference.dir, destination, { recursive: true, errorOnExist: true, force: false });
      prompt = input.description + referencePrompt(input.reference, "create");
    }
    signal.throwIfAborted();
    if (prompt) await writeJson(join(info, "opening.json"), {prompt});
    return {id: result.id, summary: result.summary};
  } catch(error) {
    // Only the browser owns this newly allocated directory. Never apply this rollback to a terminal cwd.
    await rm(cwd,{force:true,recursive:true});
    await rm(join(records,id),{force:true,recursive:true});
    throw error;
  }
}

export async function setupTools(project:string,parent:string,id:string,records:string,signal:AbortSignal,initializing=false){
    const shell=join(process.env.SystemRoot!,"System32/WindowsPowerShell/v1.0/powershell.exe");
    await promisify(execFile)(shell,["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",
      join(resources(project),"WorldEngine/native/setup-world.ps1"),"-World",id,"-WorldsRoot",parent,"-Records",records,...(initializing?["-Initializing"]:[])],{
      windowsHide:true,signal,timeout:180000,env:{...process.env,PSModulePath:join(dirname(shell),"Modules")}});
}
