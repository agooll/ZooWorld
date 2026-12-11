const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("asterIsland", {
  getState: () => ipcRenderer.invoke("aster:island:state"),
  setExpanded: (expanded) => ipcRenderer.invoke("aster:island:expand", Boolean(expanded)),
  sendPrompt: (payload) => ipcRenderer.invoke("aster:island:send-prompt", payload),
  decideApproval: (payload) => ipcRenderer.invoke("aster:island:decide-approval", payload),
  interruptTurn: (payload) => ipcRenderer.invoke("aster:island:interrupt", payload),
  openMain: () => ipcRenderer.invoke("aster:island:open-main"),
  hide: () => ipcRenderer.invoke("aster:island:hide"),
  onState: (handler) => {
    if (typeof handler !== "function") return () => {};
    const wrapped = (_event, state) => handler(state);
    ipcRenderer.on("aster:island:state", wrapped);
    return () => ipcRenderer.removeListener("aster:island:state", wrapped);
  },
});
