import { contextBridge, ipcRenderer } from 'electron';
import { INVOKE_CHANNELS, PUSH_CHANNELS, SEND_CHANNELS, type Platform, type WaveDesktop } from './bridge';

const allowed = (list: readonly string[], channel: string) => {
  if (!list.includes(channel)) throw new Error(`Unknown channel ${channel}`);
};

const bridge: WaveDesktop = {
  platform: process.platform as Platform,
  invoke: (channel, ...args) => {
    allowed(INVOKE_CHANNELS, channel);
    return ipcRenderer.invoke(channel, ...args);
  },
  send: (channel, payload) => {
    allowed(SEND_CHANNELS, channel);
    ipcRenderer.send(channel, payload);
  },
  on: (channel, handler) => {
    allowed(PUSH_CHANNELS, channel);
    const listener = (_event: unknown, payload: Parameters<typeof handler>[0]) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
  }
};

contextBridge.exposeInMainWorld('waveDesktop', bridge);
