// Exposes one function to the page: window.voiceml.getToken(identity).
// Sandboxed preload scripts are CommonJS.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('voiceml', {
  getToken: (identity) => ipcRenderer.invoke('voiceml:token', identity),
});
