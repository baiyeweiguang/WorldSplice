import { contextBridge, ipcRenderer } from "electron";
if (location.protocol === "file:" && location.pathname.endsWith("/projects.html"))
  contextBridge.exposeInMainWorld("projects", {
    subscribe: (fn: () => void) => {
      const listener = () => fn();
      ipcRenderer.on("projects:changed", listener);
      return () => {
        ipcRenderer.removeListener("projects:changed", listener);
      };
    },
    list: () => ipcRenderer.invoke("projects:list"),
    open: (id: string) => ipcRenderer.invoke("projects:open", id),
  });

if (location.protocol === "http:" && location.hostname === "127.0.0.1")
  contextBridge.exposeInMainWorld("worldDesktop", {
    home: (create = false) => ipcRenderer.invoke("world:home", create),
  });

if (
  (location.protocol === "file:" && location.pathname.endsWith("/projects.html")) ||
  (location.protocol === "http:" && location.hostname === "127.0.0.1")
)
  contextBridge.exposeInMainWorld("worldFolder", {
    separator: process.platform === "win32" ? "\\" : "/",
    choose: () => ipcRenderer.invoke("folder:choose"),
    begin: (parent: string, name: string) => ipcRenderer.invoke("folder:begin", parent, name),
  });

contextBridge.exposeInMainWorld("piModels", {
  login: (input: unknown) => ipcRenderer.invoke("models:login", input),
  folder: () => ipcRenderer.invoke("models:folder"),
  card: (choice?: unknown) => ipcRenderer.invoke("models:card", choice),
});
