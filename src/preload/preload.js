'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),

  saveProfile: (profile) => ipcRenderer.invoke('profiles:save', profile),
  deleteProfile: (id) => ipcRenderer.invoke('profiles:delete', id),
  duplicateProfile: (id) => ipcRenderer.invoke('profiles:duplicate', id),
  clearProfileData: (id) => ipcRenderer.invoke('profiles:clearData', id),
  clearProfileCache: (id) => ipcRenderer.invoke('profiles:clearCache', id),
  setProfilePinned: (id) => ipcRenderer.invoke('profiles:setPinned', id),

  saveProxy: (proxy) => ipcRenderer.invoke('proxies:save', proxy),
  deleteProxy: (id) => ipcRenderer.invoke('proxies:delete', id),
  testProxy: (id) => ipcRenderer.invoke('proxies:test', id),
  testProfileIp: (id) => ipcRenderer.invoke('profiles:testIp', id),
  testAllProfileIps: () => ipcRenderer.invoke('profiles:testAllIps'),
  autoTestDe: (opts) => ipcRenderer.invoke('proxies:autoTestDe', opts),
  refreshProxies: (opts) => ipcRenderer.invoke('proxies:refresh', opts),
  remoteTest: () => ipcRenderer.invoke('remote:test'),

  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),

  openTab: (id) => ipcRenderer.invoke('tabs:open', id),
  openAllTabs: () => ipcRenderer.invoke('tabs:openAll'),
  closeTab: (id) => ipcRenderer.invoke('tabs:close', id),
  closeAllTabs: () => ipcRenderer.invoke('tabs:closeAll'),
  toggleTabMute: (id) => ipcRenderer.invoke('tabs:toggleMute', id),
  reopenClosedTab: () => ipcRenderer.invoke('tabs:reopenClosed'),
  reloadAllTabs: () => ipcRenderer.invoke('tabs:reloadAll'),
  unloadInactiveTabs: () => ipcRenderer.invoke('tabs:unloadInactive'),
  getThumbnails: (force) => ipcRenderer.invoke('tabs:thumbnails', !!force),
  saveScreenshot: (id) => ipcRenderer.invoke('tabs:saveScreenshot', id),
  setAlwaysOnTop: (on) => ipcRenderer.invoke('ui:alwaysOnTop', on),
  activateTab: (id) => ipcRenderer.invoke('tabs:activate', id),
  navigate: (action, arg) => ipcRenderer.invoke('tabs:navigate', action, arg),
  setLayout: (layout) => ipcRenderer.invoke('ui:layout', layout),

  exportConfig: () => ipcRenderer.invoke('config:export'),
  importConfig: () => ipcRenderer.invoke('config:import'),

  onTabsChanged: (callback) => {
    ipcRenderer.on('tabs:changed', (_event, data) => callback(data));
  },
  onAutoTestProgress: (callback) => {
    ipcRenderer.on('proxies:autoProgress', (_event, data) => callback(data));
  },
  onRemoteStatusChanged: (callback) => {
    ipcRenderer.on('remote:statusChanged', (_event, data) => callback(data));
  },
  onStateChanged: (callback) => {
    ipcRenderer.on('state:changed', (_event, data) => callback(data));
  },
});
