export interface CanFrame {
  id: number;
  data: Buffer;
  ext: boolean;
}

export interface AdapterInfo {
  description: string;
  deviceType: number;
  channel: number;
  bitrate: number;
  dllPath?: string;
}

export interface CanTransportOptions {
  deviceType?: number;
  deviceIndex?: number;
  channel?: number;
  bitrate?: number;
  timing0?: number;
  timing1?: number;
  gcanDllDir?: string;
  nativeDir?: string;
  mockMemoryFile?: string;
  log?: (message: string) => void;
}

export type FrameHandler = (frame: CanFrame) => void;

export interface CanTransport {
  open(): Promise<AdapterInfo>;
  close(): Promise<void>;
  send(id: number, data: Buffer): Promise<void>;
}
