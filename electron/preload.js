'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qtradeDesktop', Object.freeze({
  platform: process.platform,
  setTheme: value => ipcRenderer.invoke('studio:theme', value),
  analyze: (config, summary) => ipcRenderer.invoke('studio:analyze', config, summary),
}));

if (process.platform === 'win32') {
  window.addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    const height = 'env(titlebar-area-height, 34px)';
    bar.className = 'windowTitle';
    bar.style.cssText = `
      position:fixed; inset:0 0 auto; height:${height}; z-index:1000;
      display:flex; align-items:center; gap:8px; padding:0 150px 0 12px;
      background:var(--frame,white); color:var(--text,#222833); font:13px "Segoe UI","Microsoft YaHei UI",sans-serif;
      white-space:nowrap; overflow:hidden; user-select:none; -webkit-app-region:drag;
    `;
    const icon = document.querySelector('.brand svg')?.cloneNode(true);
    if (icon) {
      icon.setAttribute('width', '17');
      icon.setAttribute('height', '17');
      bar.append(icon);
    }
    bar.append(document.title);
    document.body.prepend(bar);
    document.body.style.paddingTop = height;
    const header = document.querySelector('body > header');
    if (header) header.style.top = height;
  }, { once: true });
}
