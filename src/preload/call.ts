import { contextBridge, ipcRenderer } from 'electron';

const invoke = (channel: string, payload?: unknown) => ipcRenderer.invoke(channel, payload);

const callBridge = {
  getInit: () => invoke('call:getInit'),
  getIceConfig: () => invoke('call:getIceConfig'),
  sendOffer: (peer: string, sdp: unknown) => invoke('call:sendOffer', { peer, sdp }),
  sendAnswer: (peer: string, sdp: unknown) => invoke('call:sendAnswer', { peer, sdp }),
  sendIce: (peer: string, candidate: unknown) => invoke('call:sendIce', { peer, candidate }),
  sendEnd: (peer: string | null, reason: string, toAllMembers?: boolean) => invoke('call:sendEnd', { peer, reason, toAllMembers }),
  finish: (reason?: string) => invoke('call:finish', { reason }),
  close: () => invoke('call:close'),
  expand: () => invoke('call:expand'),
  onEvent: (listener: (event: unknown) => void) => {
    const wrapped = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on('call:event', wrapped);
    return () => ipcRenderer.removeListener('call:event', wrapped);
  }
};

contextBridge.exposeInMainWorld('squallCall', callBridge);
