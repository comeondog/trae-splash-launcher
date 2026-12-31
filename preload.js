const { contextBridge, ipcRenderer } = require('electron');

// 只暴露两个动作：开始交接、交接完成。渲染进程拿不到任何 node 能力
contextBridge.exposeInMainWorld('splashAPI', {
  handoff: () => ipcRenderer.send('splash:handoff'),
  done: () => ipcRenderer.send('splash:done'),
});
