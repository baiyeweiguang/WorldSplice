import { contextBridge, ipcRenderer } from "electron";
const history = {
    subscribe: (fn: () => void) => {
      const listener = () => fn();
      ipcRenderer.on("projects:changed", listener);
      return () => {
        ipcRenderer.removeListener("projects:changed", listener);
      };
    },
    list: () => ipcRenderer.invoke("projects:list"),
};
if (location.protocol === "file:" && location.pathname.endsWith("/projects.html"))
  contextBridge.exposeInMainWorld("projects", {
    ...history,
    open: (id: string) => ipcRenderer.invoke("projects:open", id),
  });

if (location.protocol === "http:" && location.hostname === "127.0.0.1")
  contextBridge.exposeInMainWorld("worldDesktop", {
    ...history,
    openRecent: (id: string) => ipcRenderer.invoke("world:open-recent", id),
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
