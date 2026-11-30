/** 广成 GCAN USBCAN transport through the vendor ECanVci64 DLL (koffi / N-API). */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AdapterInfo, CanTransport, CanTransportOptions, FrameHandler } from './types';

const BITRATE_TIMING: Record<number, [number, number]> = {
  100000: [0x04, 0x1c],
  125000: [0x03, 0x1c],
  250000: [0x01, 0x1c],
  500000: [0x00, 0x1c],
  800000: [0x00, 0x16],
  1000000: [0x00, 0x14]
};

interface GcanApi {
  lib: unknown;
  CanObj: unknown;
  InitConfig: unknown;
  BoardInfo: unknown;
  OpenDevice: (...args: any[]) => number;
  CloseDevice: (...args: any[]) => number;
  InitCAN: (...args: any[]) => number;
  StartCAN: (...args: any[]) => number;
  ResetCAN: (...args: any[]) => number;
  Transmit: (...args: any[]) => number;
  Receive: (...args: any[]) => number;
  ClearBuffer: (...args: any[]) => number;
  ReadBoardInfo: (...args: any[]) => number;
  decode: (ptr: unknown, type: unknown, len?: number) => any;
  alloc: (type: unknown, len: number) => unknown;
  free: (ptr: unknown) => void;
  as: (value: unknown, type: string) => unknown;
}

function loadKoffi(): typeof import('koffi') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('koffi');
  } catch (err) {
    throw new Error(`无法加载 koffi 原生模块：${(err as Error).message}`);
  }
}

// koffi 的命名类型在同一进程内只能注册一次，重复打开设备（如重试调试、先诊断再调试）会报
// Duplicate type name。这里按 DLL 路径缓存 API，并复用已注册的类型。
const apiCache = new Map<string, GcanApi>();

function uniqueExisting(files: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of files) {
    const key = f.toLowerCase();
    if (!seen.has(key) && fs.existsSync(f)) {
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

function searchDirs(extra?: string): string[] {
  const dirs: string[] = [];
  const push = (p?: string): void => {
    if (p) dirs.push(path.resolve(p));
  };
  push(extra);
  push(process.env.GCAN_DLL_DIR);
  push(path.join(os.homedir(), 'AppData', 'Local', 'Kangxu', 'KeilCAN', 'app'));
  for (const root of ['C:\\Program Files\\GCANTools', 'C:\\Program Files (x86)\\GCANTools', 'D:\\_software\\GCANTools']) {
    push(root);
    push(path.join(root, 'drv'));
    push(path.join(root, 'drvwin1x'));
    push(path.join(root, 'fd-drv', 'amd64'));
  }
  return dirs;
}

function findFile(dirs: string[], name: string, depth = 0): string | undefined {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (depth <= 0) return undefined;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const stack: Array<{ p: string; d: number }> = [{ p: dir, d: 0 }];
      while (stack.length) {
        const item = stack.pop()!;
        if (item.d >= depth) continue;
        for (const entry of fs.readdirSync(item.p, { withFileTypes: true })) {
          const full = path.join(item.p, entry.name);
          if (entry.isDirectory()) stack.push({ p: full, d: item.d + 1 });
          else if (entry.name.toLowerCase() === name.toLowerCase()) return full;
        }
      }
    } catch {
      // ignore inaccessible directories
    }
  }
  return undefined;
}

function prepareNativeDlls(opts: CanTransportOptions): { main: string; dependency?: string } {
  const dirs = searchDirs(opts.gcanDllDir);
  const mainSrc =
    uniqueExisting(dirs.map((d) => path.join(d, 'ECanVci64.dll')))[0] ?? findFile(dirs, 'ECanVci64.dll', 3);
  const depSrc = uniqueExisting(dirs.map((d) => path.join(d, 'CHUSBDLL64.dll')))[0] ?? findFile(dirs, 'CHUSBDLL64.dll', 3);
  if (!mainSrc) {
    throw new Error(
      '未找到 64 位广成驱动 ECanVci64.dll。请安装 GCANTools，或在设置 canMonitor.gcanDllDir 中指定目录。'
    );
  }
  const targetDir = opts.nativeDir ?? path.join(os.tmpdir(), 'can-bus-monitor-gcan');
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const mainDst = path.join(targetDir, 'ECanVci64.dll');
    fs.copyFileSync(mainSrc, mainDst);
    let depDst: string | undefined;
    if (depSrc) {
      depDst = path.join(targetDir, 'CHUSBDLL64.dll');
      fs.copyFileSync(depSrc, depDst);
    }
    return { main: mainDst, dependency: depDst ?? depSrc };
  } catch {
    return { main: mainSrc, dependency: depSrc };
  }
}

function decodeByteArray(value: unknown): string {
  if (!Array.isArray(value)) return '';
  const text = (value as number[])
    .map((b) => {
      const c = b & 0xff;
      return c >= 32 && c < 127 ? String.fromCharCode(c) : '\0';
    })
    .join('');
  const runs = text.split('\0').filter((s) => s.length >= 2);
  runs.sort((a, b) => b.length - a.length);
  return runs[0] ?? '';
}

export class GcanTransport implements CanTransport {
  private api?: GcanApi;
  private devType = 0;
  private devIndex = 0;
  private channel = 0;
  private running = false;
  private rxBuffer?: unknown;
  private openFlag = false;
  private readonly log: (m: string) => void;

  constructor(
    private readonly opts: CanTransportOptions,
    private readonly onFrame: FrameHandler
  ) {
    this.log = opts.log ?? (() => undefined);
  }

  async open(): Promise<AdapterInfo> {
    const native = prepareNativeDlls(this.opts);
    this.api = this.loadApi(native.main);
    this.devIndex = this.opts.deviceIndex ?? 0;
    this.channel = this.opts.channel ?? 0;

    const candidates = this.opts.deviceType && this.opts.deviceType > 0 ? [this.opts.deviceType] : [4, 3];
    const [t0, t1] = this.timing();
    const init = {
      AccCode: 0,
      AccMask: 0xffffffff,
      Reserved: 0,
      Filter: 0,
      Timing0: t0,
      Timing1: t1,
      Mode: 0
    };
    let opened = 0;
    let board = '';
    for (const type of candidates) {
      if (Number(this.api.OpenDevice(type, this.devIndex, 0)) !== 1) continue;
      // Drop frames left in the adapter queue by a previously crashed/timed-out session.
      try {
        this.api.ResetCAN(type, this.devIndex, this.channel);
      } catch {
        // ignore
      }
      if (Number(this.api.InitCAN(type, this.devIndex, this.channel, init)) !== 1) {
        this.api.CloseDevice(type, this.devIndex);
        continue;
      }
      if (Number(this.api.StartCAN(type, this.devIndex, this.channel)) !== 1) {
        this.api.CloseDevice(type, this.devIndex);
        continue;
      }
      opened = type;
      this.devType = type;
      this.openFlag = true;
      board = this.readBoardInfo(type);
      break;
    }
    if (!opened) {
      throw new Error(
        '打开广成 USBCAN 失败：请确认设备已插好、驱动已安装、波特率与目标一致，且 Keil/上位机监控等程序没有占用同一台设备。'
      );
    }

    this.rxBuffer = this.api.alloc(this.api.CanObj, 128);
    this.running = true;
    this.receiveLoop();

    const bitrate = this.opts.bitrate ?? 250000;
    const family = this.devType === 3 ? 'USBCAN-I' : this.devType === 4 ? 'USBCAN-II' : `USBCAN(类型${this.devType})`;
    return {
      description: `广成 ${family}${board ? ` [${board}]` : ''} CH${this.channel + 1} ${bitrate / 1000}kbps`,
      deviceType: this.devType,
      channel: this.channel,
      bitrate,
      dllPath: native.main
    };
  }

  private timing(): [number, number] {
    if (this.opts.timing0 !== undefined && this.opts.timing1 !== undefined) {
      return [this.opts.timing0 & 0xff, this.opts.timing1 & 0xff];
    }
    const bitrate = this.opts.bitrate ?? 250000;
    const timing = BITRATE_TIMING[bitrate];
    if (!timing) throw new Error(`不支持的 CAN 波特率 ${bitrate}`);
    return timing;
  }

  private readBoardInfo(devType: number): string {
    if (!this.api) return '';
    try {
      const ptr = this.api.alloc(this.api.BoardInfo, 1);
      const ok = Number(this.api.ReadBoardInfo(devType, this.devIndex, ptr));
      if (ok !== 1) {
        this.api.free(ptr);
        return '';
      }
      const info = this.api.decode(ptr, this.api.BoardInfo) as {
        Str_Serial_Num?: unknown;
        Str_hw_Type?: unknown;
      };
      this.api.free(ptr);
      const serial = decodeByteArray(info.Str_Serial_Num);
      const hw = decodeByteArray(info.Str_hw_Type);
      return [serial, hw].filter(Boolean).join(' ');
    } catch {
      return '';
    }
  }

  private loadApi(dllPath: string): GcanApi {
    const cacheKey = dllPath.toLowerCase();
    const cached = apiCache.get(cacheKey);
    if (cached) return cached;

    const koffi = loadKoffi();
    const named = (name: string, factory: () => ReturnType<typeof koffi.struct>): ReturnType<typeof koffi.struct> => {
      try {
        return koffi.resolve(name);
      } catch {
        return factory();
      }
    };
    const CanObj = named('CAN_OBJ_GCAN', () =>
      koffi.struct('CAN_OBJ_GCAN', {
        ID: 'uint32',
        TimeStamp: 'uint32',
        TimeFlag: 'uint8',
        SendType: 'uint8',
        RemoteFlag: 'uint8',
        ExternFlag: 'uint8',
        DataLen: 'uint8',
        Data: koffi.array('uint8', 8, 'Array'),
        Reserved: koffi.array('uint8', 3, 'Array')
      })
    );
    const InitConfig = named('INIT_CONFIG_GCAN', () =>
      koffi.struct('INIT_CONFIG_GCAN', {
        AccCode: 'uint32',
        AccMask: 'uint32',
        Reserved: 'uint32',
        Filter: 'uint8',
        Timing0: 'uint8',
        Timing1: 'uint8',
        Mode: 'uint8'
      })
    );
    const BoardInfo = named('BOARD_INFO_GCAN', () =>
      koffi.struct('BOARD_INFO_GCAN', {
        Str_Serial_Num: koffi.array('uint8', 20, 'Array'),
        Str_hw_Type: koffi.array('uint8', 40, 'Array'),
        Reserved: koffi.array('uint16', 4, 'Array')
      })
    );

    let lib: ReturnType<typeof koffi.load>;
    try {
      lib = koffi.load(dllPath);
    } catch (err) {
      const hint = path.dirname(dllPath);
      throw new Error(`加载 ECanVci64.dll 失败：${(err as Error).message}\n请确认 ${hint} 下同时存在 CHUSBDLL64.dll 和 VC++2013 运行库。`);
    }
    const api: GcanApi = {
      lib,
      CanObj,
      InitConfig,
      BoardInfo,
      OpenDevice: lib.func('uint32 OpenDevice(uint32 DevType, uint32 DevIndex, uint32 Reserved)'),
      CloseDevice: lib.func('uint32 CloseDevice(uint32 DevType, uint32 DevIndex)'),
      InitCAN: lib.func('uint32 InitCAN(uint32 DevType, uint32 DevIndex, uint32 CANIndex, INIT_CONFIG_GCAN *pInitConfig)'),
      StartCAN: lib.func('uint32 StartCAN(uint32 DevType, uint32 DevIndex, uint32 CANIndex)'),
      ResetCAN: lib.func('uint32 ResetCAN(uint32 DevType, uint32 DevIndex, uint32 CANIndex)'),
      Transmit: lib.func('uint32 Transmit(uint32 DevType, uint32 DevIndex, uint32 CANIndex, CAN_OBJ_GCAN *pSend, uint32 Len)'),
      Receive: lib.func('uint32 Receive(uint32 DevType, uint32 DevIndex, uint32 CANIndex, CAN_OBJ_GCAN *pReceive, uint32 Len, int32 WaitTime)'),
      ClearBuffer: lib.func('uint32 ClearBuffer(uint32 DevType, uint32 DevIndex, uint32 CANIndex)'),
      ReadBoardInfo: lib.func('uint32 ReadBoardInfo(uint32 DevType, uint32 DevIndex, BOARD_INFO_GCAN *pInfo)'),
      decode: koffi.decode as unknown as GcanApi['decode'],
      alloc: koffi.alloc as unknown as GcanApi['alloc'],
      free: koffi.free as unknown as GcanApi['free'],
      as: koffi.as as unknown as GcanApi['as']
    };
    apiCache.set(cacheKey, api);
    return api;
  }

  private receiveLoop(): void {
    if (!this.running || !this.api || !this.rxBuffer) return;
    try {
      const n = Number(this.api.Receive(this.devType, this.devIndex, this.channel, this.rxBuffer, 128, 5));
      if (n > 0) {
        const frames = this.api.decode(this.rxBuffer, this.api.CanObj, Math.min(n, 128)) as Array<{
          ID: number;
          RemoteFlag: number;
          ExternFlag: number;
          DataLen: number;
          Data: number[];
        }>;
        for (const f of frames) {
          if (f.RemoteFlag) continue;
          const len = Math.max(0, Math.min(8, f.DataLen | 0));
          const data = Buffer.from((f.Data ?? []).slice(0, len));
          this.onFrame({ id: f.ID >>> 0, data, ext: !!f.ExternFlag });
        }
      }
    } catch (err) {
      this.log(`CAN 接收异常: ${(err as Error).message}`);
    }
    setTimeout(() => this.receiveLoop(), 0);
  }

  async send(id: number, data: Buffer): Promise<void> {
    if (!this.api || !this.openFlag) throw new Error('CAN 适配器未打开');
    if (data.length > 8) throw new Error('CAN 帧长度超过 8 字节');
    const payload = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < data.length; i++) payload[i] = data[i];
    const frame = {
      ID: id >>> 0,
      TimeStamp: 0,
      TimeFlag: 0,
      // Single-shot: the monitor protocol has its own retries. This avoids
      // endless CAN retransmissions when the target is unplugged/rebooting.
      SendType: 1,
      RemoteFlag: 0,
      ExternFlag: 0,
      DataLen: data.length,
      Data: payload,
      Reserved: [0, 0, 0]
    };
    const res = Number(this.api.Transmit(this.devType, this.devIndex, this.channel, this.api.as(frame, 'CAN_OBJ_GCAN *'), 1));
    if (res !== 1) throw new Error('CAN 发送失败（发送队列已满或总线错误）');
  }

  async close(): Promise<void> {
    this.running = false;
    if (!this.api) return;
    if (this.openFlag) {
      try {
        this.api.ClearBuffer(this.devType, this.devIndex, this.channel);
        this.api.ResetCAN(this.devType, this.devIndex, this.channel);
      } catch {
        // ignore
      }
      try {
        this.api.CloseDevice(this.devType, this.devIndex);
      } catch {
        // ignore
      }
      this.openFlag = false;
    }
    if (this.rxBuffer) {
      this.api.free(this.rxBuffer);
      this.rxBuffer = undefined;
    }
  }
}

export function isGcanDllAvailable(): boolean {
  try {
    const dirs = searchDirs();
    return !!uniqueExisting(dirs.map((d) => path.join(d, 'ECanVci64.dll')))[0];
  } catch {
    return false;
  }
}
