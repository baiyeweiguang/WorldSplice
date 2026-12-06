import { randomUUID } from "node:crypto";
import { cp, mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initializeWorldSession, prepareWorldForChat, type WorldSessionHost } from "./session.ts";

interface WorldInput { folderName?: string; description: string; reference?: { id: string; dir: string; prompt: string } }

export async function createWorldWorkspace(host: WorldSessionHost, records: string, input: WorldInput, signal: AbortSignal, parent: string, opening: "chat" | "terminal") {
  if (input.reference && !/^[a-zA-Z0-9_-]+$/.test(input.reference.id)) throw Error("Invalid observation id");
  if(input.folderName!==undefined){if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.folderName) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(input.folderName))throw Error("世界文件夹名称无效。");}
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
    const info = join(records, id);
    const sessions = join(info, "sessions");
    const result = opening === "chat"
      ? await prepareWorldForChat(cwd, input.description, sessions, signal, host)
      : await initializeWorldSession(cwd, input.description, host, sessions, AbortSignal.any([signal, AbortSignal.timeout(1080000)]));
    let prompt = result.openingPrompt;
    if (input.reference) {
      const destination = join(cwd, "output", "observations", input.reference.id);
      await cp(input.reference.dir, destination, { recursive: true, errorOnExist: true, force: false });
      prompt = input.description + input.reference.prompt;
    }
    signal.throwIfAborted();
    if (prompt) await writeFile(join(info, "opening.json"), JSON.stringify({prompt}), { flag: "wx" });
    return {id: result.id, summary: result.summary};
  } catch(error) {
    // Only the browser owns this newly allocated directory. Never apply this rollback to a terminal cwd.
    await rm(cwd,{force:true,recursive:true});
    await rm(join(records,id),{force:true,recursive:true});
    throw error;
  }
}
