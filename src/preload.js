const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('voiceAnswer', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  setCaptureState: (active) => ipcRenderer.invoke('capture:set-state', active),
  getMemory: () => ipcRenderer.invoke('memory:get'),
  saveMemory: (history) => ipcRenderer.invoke('memory:save', history),
  clearMemory: () => ipcRenderer.invoke('memory:clear'),
  listOllamaModels: (url) => ipcRenderer.invoke('ollama:list-models', url),
  getCodexStatus: () => ipcRenderer.invoke('codex:status'),
  loginCodex: () => ipcRenderer.invoke('codex:login'),
  onCodexLoginOutput: (callback) => {
    const listener = (_event, output) => callback(output);
    ipcRenderer.on('codex:login-output', listener);
    return () => ipcRenderer.removeListener('codex:login-output', listener);
  },
  transcribe: (payload) => ipcRenderer.invoke('audio:transcribe', payload),
  answer: (payload) => ipcRenderer.invoke('ai:answer', payload),
  cancelRequest: (requestId) => ipcRenderer.invoke('request:cancel', requestId),
  onAnswerDelta: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('ai:answer-delta', listener);
    return () => ipcRenderer.removeListener('ai:answer-delta', listener);
  },
  onCaptureCommand: (callback) => {
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('capture-command', listener);
    return () => ipcRenderer.removeListener('capture-command', listener);
  }
});
