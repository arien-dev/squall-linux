import type { SquallBridge, SquallCallBridge } from '../../shared/protocol';

declare global {
  interface Window {
    squall: SquallBridge & { getPathForFile: (file: File) => string };
    squallCall: SquallCallBridge;
  }
}

export {};
