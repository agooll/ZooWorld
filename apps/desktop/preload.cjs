const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("asterDesktop", {
  workbench: (action, input) => ipcRenderer.invoke("aster:workbench", action, input),
  getInfo: () => ipcRenderer.invoke("aster:info"),
  getNetworkInfo: () => ipcRenderer.invoke("aster:network-info"),
  preflight: () => ipcRenderer.invoke("aster:preflight"),
  pickDirectory: (defaultPath) => ipcRenderer.invoke("aster:pick-directory", defaultPath),
  pickRoomDirectory: (roomId, defaultPath) => ipcRenderer.invoke("aster:pick-room-directory", roomId, defaultPath),
  chooseWorkspace: (suggestedPath) => ipcRenderer.invoke("aster:choose-workspace", suggestedPath),
  openDataDirectory: () => ipcRenderer.invoke("aster:open-data"),
  restart: () => ipcRenderer.invoke("aster:restart"),
  acp: {
    setEnabled: (id, enabled) => ipcRenderer.invoke("aster:acp:set-enabled", id, enabled),
  },
  preferences: {
    get: () => ipcRenderer.invoke("aster:preferences:get"),
    set: (patch) => ipcRenderer.invoke("aster:preferences:set", patch),
  },
  island: {
    status: () => ipcRenderer.invoke("aster:island:status"),
    toggle: () => ipcRenderer.invoke("aster:island:toggle"),
    setVisible: (visible) => ipcRenderer.invoke("aster:island:set-visible", visible),
  },
  tunnel: {
    status: () => ipcRenderer.invoke("aster:tunnel:status"),
    start: () => ipcRenderer.invoke("aster:tunnel:start"),
    stop: () => ipcRenderer.invoke("aster:tunnel:stop"),
  },
  updater: {
    status: () => ipcRenderer.invoke("aster:update:status"),
    check: () => ipcRenderer.invoke("aster:update:check"),
    download: () => ipcRenderer.invoke("aster:update:download"),
    install: () => ipcRenderer.invoke("aster:update:install"),
  },
  apiKeys: {
    status: () => ipcRenderer.invoke("aster:api-keys:list"),
    set: (profileId, apiKey) => ipcRenderer.invoke("aster:api-keys:set", { profileId, apiKey }),
    remove: (profileId) => ipcRenderer.invoke("aster:api-keys:delete", { profileId }),
  },
  quickCapture: {
    status: () => ipcRenderer.invoke("aster:quick-capture:status"),
    trigger: (intent, text) => ipcRenderer.invoke("aster:quick-capture:trigger", { intent, text }),
    setShortcut: (shortcut) => ipcRenderer.invoke("aster:quick-capture:set-shortcut", { shortcut }),
    consume: () => ipcRenderer.invoke("aster:quick-capture:consume"),
    onCapture: (listener) => {
      if (typeof listener !== "function") return () => {};
      const wrapped = (_event, payload) => listener(payload);
      ipcRenderer.on("aster:quick-capture", wrapped);
      return () => ipcRenderer.removeListener("aster:quick-capture", wrapped);
    },
  },
});
