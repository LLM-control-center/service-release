// Only the phone window uses this: a tiny, fixed API to the main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('phone', {
  state: () => ipcRenderer.invoke('phone:state'),
  set: (on) => ipcRenderer.invoke('phone:set', !!on),
  revoke: () => ipcRenderer.invoke('phone:revoke'),
});
