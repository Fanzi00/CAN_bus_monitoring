import { DwarfSymbols } from '../dwarf/types';
import { GcanTransport } from '../can/gcan';
import { MockTransport } from '../can/mock';
import { AdapterInfo, CanFrame, CanTransport, CanTransportOptions } from '../can/types';
import {
  AgentInfo,
  DEFAULT_IDS,
  MON,
  buildInfo,
  buildNativeWrite,
  buildRead,
  parseInfoAck,
  parseReadAck,
  parseWriteAck
} from './protocol';

export interface MonitorOptions extends CanTransportOptions {
  adapter: 'gcan' | 'mock';
  requestId?: number;
  responseId?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  cacheTtlMs?: number;
}

interface BaseJob {
  seq: number;
  attempts: number;
  timer?: NodeJS.Timeout;
  resolve: (value: Buffer) => void;
  reject: (err: Error) => void;
}

interface ReadJob extends BaseJob {
  kind: 'read';
  addr: number;
  len: number;
}

interface WriteJob extends BaseJob {
  kind: 'write';
  addr: number;
  data: Buffer;
}

type Job = ReadJob | WriteJob;

interface InfoWaiter {
  seq: number;
  attempts: number;
  timer?: NodeJS.Timeout;
  resolve: (info: AgentInfo) => void;
  reject: (err: Error) => void;
}

export class MonitorSession {
  readonly symbols: DwarfSymbols;
  readonly options: Required<Pick<MonitorOptions, 'requestId' | 'responseId' | 'timeoutMs' | 'pollIntervalMs' | 'cacheTtlMs'>>;
  info?: AgentInfo;
  adapterInfo?: AdapterInfo;

  private transport: CanTransport;
  private pending = new Map<number, Job>();
  private queue: Job[] = [];
  private active = 0;
  private readonly window = 4;
  private nextSeq = 1;
  private cache = new Map<string, { data: Buffer; time: number }>();
  private inflight = new Map<string, Promise<Buffer>>();
  private infoWaiters = new Map<number, InfoWaiter>();
  private closed = false;
  private readonly log: (message: string) => void;

  constructor(symbols: DwarfSymbols, options: MonitorOptions) {
    this.symbols = symbols;
    this.options = {
      requestId: options.requestId ?? DEFAULT_IDS.request,
      responseId: options.responseId ?? DEFAULT_IDS.response,
      timeoutMs: options.timeoutMs ?? 1000,
      pollIntervalMs: options.pollIntervalMs ?? 200,
      cacheTtlMs: options.cacheTtlMs ?? Math.max(60, options.pollIntervalMs ?? 200)
    };
    this.log = options.log ?? (() => undefined);
    const onFrame = (frame: CanFrame): void => this.handleFrame(frame);
    this.transport =
      options.adapter === 'mock' ? new MockTransport(options, onFrame) : new GcanTransport(options, onFrame);
  }

  async open(): Promise<AdapterInfo> {
    this.adapterInfo = await this.transport.open();
    try {
      this.info = await this.probe();
    } catch (err) {
      try {
        await this.transport.close();
      } catch {
        // ignore
      }
      throw err;
    }
    this.log(`监控代理已连接: v${this.info.versionText} 协议 ${this.info.protocol} RAM配置 ${this.info.ramProfile}`);
    return this.adapterInfo;
  }

  static async connect(symbols: DwarfSymbols, options: MonitorOptions): Promise<MonitorSession> {
    const session = new MonitorSession(symbols, options);
    await session.open();
    return session;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.pending.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.reject(new Error('监控会话已关闭'));
    }
    this.pending.clear();
    for (const waiter of this.infoWaiters.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error('监控会话已关闭'));
    }
    this.infoWaiters.clear();
    this.queue = [];
    try {
      await this.transport.close();
    } catch {
      // ignore
    }
  }

  private allocSeq(): number {
    for (let i = 0; i < 256; i++) {
      this.nextSeq = (this.nextSeq + 1) & 0xff;
      if (!this.pending.has(this.nextSeq) && !this.infoWaiters.has(this.nextSeq)) return this.nextSeq;
    }
    throw new Error('CAN 请求序号耗尽');
  }

  private async probe(): Promise<AgentInfo> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.requestInfo();
      } catch (err) {
        lastError = err as Error;
      }
    }
    throw new Error(
      `未收到 CAN 监控代理应答（${lastError?.message ?? '超时'}）。请确认：\n` +
        '1. 固件已用本插件适配并重新编译烧录；\n' +
        '2. 波特率与目标 CAN 一致；\n' +
        '3. CAN 卡通道接到目标 CAN1/CAN2。'
    );
  }

  private requestInfo(): Promise<AgentInfo> {
    return new Promise<AgentInfo>((resolve, reject) => {
      const seq = this.allocSeq();
      const waiter: InfoWaiter = { seq, attempts: 1, resolve, reject };
      this.infoWaiters.set(seq, waiter);
      const arm = (): void => {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.timer = setTimeout(() => {
          this.infoWaiters.delete(waiter.seq);
          if (waiter.attempts >= 2) {
            waiter.reject(new Error('INFO 请求超时'));
            return;
          }
          waiter.attempts++;
          waiter.seq = this.allocSeq();
          this.infoWaiters.set(waiter.seq, waiter);
          arm();
          this.transport.send(this.options.requestId, buildInfo(waiter.seq)).catch((err) => {
            if (waiter.timer) clearTimeout(waiter.timer);
            this.infoWaiters.delete(waiter.seq);
            waiter.reject(err as Error);
          });
        }, this.options.timeoutMs);
      };
      arm();
      this.transport.send(this.options.requestId, buildInfo(seq)).catch((err) => {
        if (waiter.timer) clearTimeout(waiter.timer);
        this.infoWaiters.delete(seq);
        reject(err as Error);
      });
    });
  }

  private enqueueRead(addr: number, len: number, fresh = false): Promise<Buffer> {
    const key = `${addr}:${len}`;
    if (!fresh) {
      const cached = this.cache.get(key);
      if (cached && Date.now() - cached.time <= this.options.cacheTtlMs) return Promise.resolve(cached.data);
      const running = this.inflight.get(key);
      if (running) return running;
    }
    const job = new Promise<Buffer>((resolve, reject) => {
      this.queue.push({ kind: 'read', addr, len, seq: 0, attempts: 0, resolve, reject });
      this.pump();
    });
    if (!fresh) {
      this.inflight.set(key, job);
      job.finally(() => this.inflight.delete(key)).catch(() => undefined);
    }
    return job;
  }

  async read(addr: number, len: number, fresh = false): Promise<Buffer> {
    if (len <= 0) return Buffer.alloc(0);
    if (len > 0x1000) throw new Error('单次读取长度过大');
    if (len <= 2) {
      const data = await this.enqueueRead(addr, len, fresh);
      if (!fresh) this.cache.set(`${addr}:${len}`, { data, time: Date.now() });
      return data;
    }
    const chunks: Array<Promise<Buffer>> = [];
    for (let offset = 0; offset < len; offset += 2) {
      chunks.push(this.enqueueRead(addr + offset, Math.min(2, len - offset), fresh));
    }
    const parts = await Promise.all(chunks);
    const out = Buffer.concat(parts).subarray(0, len);
    if (!fresh) this.cache.set(`${addr}:${len}`, { data: out, time: Date.now() });
    return out;
  }

  async writeNative(addr: number, data: Buffer): Promise<void> {
    if (data.length !== 1 && data.length !== 2 && data.length !== 4) {
      throw new Error(`只支持写入 1/2/4 字节变量（当前 ${data.length} 字节）`);
    }
    const frame = buildNativeWrite(0, addr, data);
    void frame;
    await new Promise<void>((resolve, reject) => {
      this.queue.push({ kind: 'write', addr, data, seq: 0, attempts: 0, resolve: () => resolve(), reject });
      this.pump();
    });
    this.invalidate(addr, data.length);
  }

  private invalidate(addr: number, len: number): void {
    for (const key of Array.from(this.cache.keys())) {
      const [a, l] = key.split(':').map(Number);
      if (a + l > addr && addr + len > a) this.cache.delete(key);
    }
    for (const key of Array.from(this.inflight.keys())) {
      if (key.startsWith(`${addr}:`)) this.inflight.delete(key);
    }
  }

  private pump(): void {
    if (this.closed) return;
    while (this.active < this.window && this.queue.length) {
      const job = this.queue.shift()!;
      this.dispatch(job);
    }
  }

  private dispatch(job: Job): void {
    job.seq = this.allocSeq();
    job.attempts++;
    this.pending.set(job.seq, job);
    this.active++;
    job.timer = setTimeout(() => this.onTimeout(job), this.options.timeoutMs);
    const bytes = job.kind === 'read' ? buildRead(job.seq, job.addr, job.len) : buildNativeWrite(job.seq, job.addr, job.data);
    this.transport.send(this.options.requestId, bytes).catch((err) => this.fail(job, err as Error));
  }

  private fail(job: Job, err: Error): void {
    if (job.timer) clearTimeout(job.timer);
    if (this.pending.get(job.seq) === job) this.pending.delete(job.seq);
    this.active = Math.max(0, this.active - 1);
    job.reject(err);
    this.pump();
  }

  private onTimeout(job: Job): void {
    if (this.pending.get(job.seq) !== job) return;
    this.pending.delete(job.seq);
    if (job.attempts >= 2) {
      this.active = Math.max(0, this.active - 1);
      const what = job.kind === 'read' ? `读取 0x${job.addr.toString(16).toUpperCase()}` : `写入 0x${job.addr.toString(16).toUpperCase()}`;
      job.reject(new Error(`${what} 超时（请检查 CAN 连接与波特率）`));
      this.pump();
      return;
    }
    // Retry with a new sequence number: the agent drops byte-identical repeats.
    job.seq = this.allocSeq();
    this.pending.set(job.seq, job);
    job.attempts++;
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => this.onTimeout(job), this.options.timeoutMs);
    const bytes = job.kind === 'read' ? buildRead(job.seq, job.addr, job.len) : buildNativeWrite(job.seq, job.addr, job.data);
    this.transport.send(this.options.requestId, bytes).catch((err) => this.fail(job, err as Error));
  }

  private handleFrame(frame: CanFrame): void {
    if (frame.id !== this.options.responseId) return;
    const data = frame.data;
    if (!data.length) return;
    if (data[0] === MON.ackRead) {
      const ack = parseReadAck(data);
      if (!ack) return;
      const job = this.pending.get(ack.seq);
      if (!job || job.kind !== 'read') return;
      if (ack.status !== 0) {
        this.fail(job, new Error(this.readStatusText(ack.status, job.addr)));
        return;
      }
      const value = Buffer.alloc(job.len);
      value[0] = ack.value & 0xff;
      if (job.len > 1) value[1] = (ack.value >> 8) & 0xff;
      if (job.timer) clearTimeout(job.timer);
      this.pending.delete(job.seq);
      this.active = Math.max(0, this.active - 1);
      job.resolve(value);
      this.pump();
      return;
    }
    if (data[0] === MON.ackWrite) {
      const ack = parseWriteAck(data);
      if (!ack) return;
      const job = this.pending.get(ack.seq);
      if (!job || job.kind !== 'write') return;
      if (ack.status !== 0) {
        this.fail(job, new Error(this.writeStatusText(ack.status)));
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      this.pending.delete(job.seq);
      this.active = Math.max(0, this.active - 1);
      job.resolve(Buffer.alloc(0));
      this.pump();
      return;
    }
    if (data[0] === MON.ackInfo) {
      const info = parseInfoAck(data);
      if (!info) return;
      const waiter = this.infoWaiters.get(data[1]);
      if (!waiter) return;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.infoWaiters.delete(data[1]);
      waiter.resolve(info);
    }
  }

  private readStatusText(status: number, addr: number): string {
    switch (status) {
      case 1:
        return `地址 0x${addr.toString(16).toUpperCase()} 不在监控代理允许的 RAM 范围`;
      case 2:
        return '监控代理拒绝了读取长度';
      default:
        return `读取失败（状态 ${status}）`;
    }
  }

  private writeStatusText(status: number): string {
    switch (status) {
      case 1:
        return '写入地址不在 RAM 范围';
      case 2:
        return '写入长度不受支持';
      case 3:
        return '强制写槽位已满';
      case 4:
        return '监控会话未打开';
      default:
        return `写入失败（状态 ${status}）`;
    }
  }

  clearCache(): void {
    this.cache.clear();
  }
}

export class MonitorRegistry {
  private _session?: MonitorSession;
  private readonly listeners = new Set<() => void>();

  get session(): MonitorSession | undefined {
    return this._session;
  }

  setSession(session: MonitorSession | undefined): void {
    this._session = session;
    for (const listener of this.listeners) listener();
  }

  onDidChange(listener: () => void): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
}
