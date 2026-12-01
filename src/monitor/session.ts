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
  buildSnapshotReadonly,
  buildTableBegin,
  buildTableCommit,
  buildTableEntry,
  crc16Table,
  parseInfoAck,
  parseReadAck,
  parseSnapshotFrame,
  parseWriteAck
} from './protocol';

export interface MonitorOptions extends CanTransportOptions {
  adapter: 'gcan' | 'mock';
  requestId?: number;
  responseId?: number;
  tableId?: number;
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
  readonly options: Required<
    Pick<MonitorOptions, 'requestId' | 'responseId' | 'tableId' | 'timeoutMs' | 'pollIntervalMs' | 'cacheTtlMs'>
  >;
  info?: AgentInfo;
  adapterInfo?: AdapterInfo;

  private transport: CanTransport;
  private pending = new Map<number, Job>();
  private queue: Job[] = [];
  private active = 0;
  // 代理每次只处理一条请求帧（接收缓冲按 ID 覆盖），并发发送会互相丢弃。
  private readonly window = 1;
  private nextSeq = 1;
  private cache = new Map<string, { data: Buffer; time: number }>();
  private inflight = new Map<string, Promise<Buffer>>();
  private infoWaiters = new Map<number, InfoWaiter>();
  private closed = false;
  private readonly log: (message: string) => void;

  private snapshot = {
    key: '',
    entries: [] as Array<{ addr: number; len: number }>,
    generation: 0,
    token: 0,
    bytes: 0,
    frames: 0,
    configured: false,
    running: false,
    busy: false,
    nextTry: 0,
    timer: undefined as NodeJS.Timeout | undefined
  };
  private controlWaiter?: {
    code: number;
    slot?: number;
    resolve: () => void;
    reject: (err: Error) => void;
  };
  private snapshotWaiters = new Map<string, { resolve: (data: Buffer) => void; reject: (err: Error) => void }>();
  private snapshotBuffers = new Map<string, Buffer>();
  private snapshotFailures = 0;

  constructor(symbols: DwarfSymbols, options: MonitorOptions) {
    this.symbols = symbols;
    this.options = {
      requestId: options.requestId ?? DEFAULT_IDS.request,
      responseId: options.responseId ?? DEFAULT_IDS.response,
      tableId: options.tableId ?? DEFAULT_IDS.table,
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
    this.stopSnapshot();
    for (const waiter of this.snapshotWaiters.values()) waiter.reject(new Error('监控会话已关闭'));
    this.snapshotWaiters.clear();
    if (this.controlWaiter) this.controlWaiter.reject(new Error('监控会话已关闭'));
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

  private cacheTtl(): number {
    // 快照轮询期间缓存要覆盖一个采样周期，避免周期边界掉回逐条 READ。
    return this.snapshot.configured
      ? Math.max(1000, this.options.pollIntervalMs * 4)
      : this.options.cacheTtlMs;
  }

  private enqueueRead(addr: number, len: number, fresh = false): Promise<Buffer> {
    const key = `${addr}:${len}`;
    if (!fresh) {
      const cached = this.cache.get(key);
      if (cached && Date.now() - cached.time <= this.cacheTtl()) return Promise.resolve(cached.data);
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
    const wholeKey = `${addr}:${len}`;
    if (!fresh) {
      // 多字节读取也要走整块缓存，否则数组预览每个刷新周期都会重新发 READ。
      const cached = this.cache.get(wholeKey);
      if (cached && Date.now() - cached.time <= this.cacheTtl()) return cached.data;
    }
    if (len <= 2) {
      const data = await this.enqueueRead(addr, len, fresh);
      if (!fresh) this.cache.set(wholeKey, { data, time: Date.now() });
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

  /** 配置并启动快照表轮询，变量值会被批量写入缓存，后续读取直接命中缓存。 */
  syncSnapshotEntries(entries: Array<{ addr: number; len: number }>): void {
    const normalized: Array<{ addr: number; len: number }> = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.len !== 1 && entry.len !== 2) continue;
      if (!this.isSnapshotRam(entry.addr, entry.len)) continue;
      const key = `${entry.addr}:${entry.len}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({ addr: entry.addr, len: entry.len });
      if (normalized.length >= 64) break;
    }
    const key = normalized.map((entry) => `${entry.addr}:${entry.len}`).join(',');
    if (key === this.snapshot.key && this.snapshot.running) return;
    this.stopSnapshot();
    this.snapshot.key = key;
    this.snapshot.entries = normalized;
    if (!normalized.length) return;
    this.snapshot.running = true;
    const tick = async (): Promise<void> => {
      if (this.closed || this.snapshot.busy) return;
      this.snapshot.busy = true;
      try {
        if (!this.snapshot.configured) {
          if (Date.now() < this.snapshot.nextTry) return;
          try {
            await this.configureSnapshot();
          } catch (err) {
            // 配置失败后稍等再试，避免高频 BEGIN 抢占 0x7F0 的接收槽位。
            this.snapshot.nextTry = Date.now() + 2000;
            throw err;
          }
        }
        this.primeSnapshotCache(await this.readSnapshotSample());
        this.snapshotFailures = 0;
      } catch (err) {
        // 单次采样失败（主循环忙）不应立刻重建整张表，连续失败才回退。
        this.snapshotFailures++;
        if (this.snapshotFailures >= 3) {
          this.snapshot.configured = false;
          this.snapshotFailures = 0;
          this.log(`快照轮询失败: ${(err as Error).message}`);
        }
      } finally {
        this.snapshot.busy = false;
      }
    };
    this.snapshot.timer = setInterval(() => void tick(), Math.max(80, Math.floor(this.options.pollIntervalMs / 2)));
    this.snapshot.timer.unref?.();
    void tick();
  }

  stopSnapshot(): void {
    if (this.snapshot.timer) clearInterval(this.snapshot.timer);
    this.snapshot.timer = undefined;
    this.snapshot.running = false;
    this.snapshot.key = '';
    this.snapshot.configured = false;
    this.snapshot.nextTry = 0;
    this.snapshotFailures = 0;
    this.snapshotBuffers.clear();
  }

  /** 快照表是否已启用（启用后变量值来自批量快照，不再逐条 READ）。 */
  get snapshotActive(): boolean {
    return this.snapshot.configured && this.snapshot.running;
  }

  private isSnapshotRam(addr: number, len: number): boolean {
    if (addr < 0) return false;
    // 代理按 CAN_MONITOR_RAM_PROFILE 决定可用范围（默认 32K 本地 + 32K AHB），
    // 这里跟随 INFO 返回的 profile，避免漏掉高地址变量。
    const profile = this.info?.ramProfile ?? 3;
    const localLimit = 0x10004000 + (profile & 1 ? 0x4000 : 0);
    const ahbLimit = 0x20080000 + (profile & 2 ? 0x4000 : 0);
    const local = addr >= MON.ramLocalBase && addr + len <= localLimit;
    const ahb = addr >= MON.ramAhbBase && addr + len <= ahbLimit;
    return local || ahb;
  }

  private async configureSnapshot(): Promise<void> {
    const entries = this.snapshot.entries;
    const count = entries.length;
    const generation = ((this.snapshot.generation + 1) & 0xff) || 1;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.sendTableFrame(buildTableBegin(this.allocSeq(), generation, count), 0xd0);
        for (let slot = 0; slot < count; slot++) {
          // 表条目由代理在 0x7F2 上接收（MON_REQ_ID 上会被直接忽略）。
          await this.sendTableFrame(
            buildTableEntry(slot, entries[slot].addr, entries[slot].len, generation, attempt),
            0xd1,
            slot,
            this.options.tableId
          );
        }
        const crc = crc16Table(entries.map((entry, slot) => ({ slot, addr: entry.addr, len: entry.len })));
        await this.sendTableFrame(buildTableCommit(this.allocSeq(), generation, count, crc), 0xd2);
        this.snapshot.generation = generation;
        this.snapshot.bytes = entries.reduce((sum, entry) => sum + entry.len, 0);
        this.snapshot.frames = Math.ceil(this.snapshot.bytes / 5);
        this.snapshot.configured = true;
        this.log(`快照表已启用: ${count} 项, ${this.snapshot.bytes} 字节, ${this.snapshot.frames} 帧/次`);
        return;
      } catch (err) {
        lastError = err as Error;
      }
    }
    throw lastError ?? new Error('快照表配置失败');
  }

  private sendTableFrame(frame: Buffer, code: number, slot?: number, id = this.options.requestId): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.controlWaiter) {
        reject(new Error('快照表配置忙'));
        return;
      }
      const timer = setTimeout(() => {
        if (this.controlWaiter?.code === code) this.controlWaiter = undefined;
        reject(new Error(`快照表命令 0x${code.toString(16).toUpperCase()} 无应答`));
      }, Math.max(400, Math.floor(this.options.timeoutMs / 2)));
      this.controlWaiter = {
        code,
        slot,
        resolve: () => {
          clearTimeout(timer);
          this.controlWaiter = undefined;
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          this.controlWaiter = undefined;
          reject(err);
        }
      };
      this.transport.send(id, frame).catch((err) => {
        clearTimeout(timer);
        this.controlWaiter = undefined;
        reject(err as Error);
      });
    });
  }

  private async readSnapshotSample(): Promise<Buffer> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.streamSnapshot();
      } catch (err) {
        lastError = err as Error;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    }
    throw lastError ?? new Error('快照采样失败');
  }

  private async streamSnapshot(): Promise<Buffer> {
    const { frames, bytes, generation } = this.snapshot;
    const token = ((this.snapshot.token + 1) & 0xff) || 1;
    this.snapshot.token = token;
    const out = Buffer.alloc(bytes);
    let frame = 0;
    while (frame < frames) {
      const credits = Math.min(4, frames - frame);
      await this.transport.send(
        this.options.requestId,
        buildSnapshotReadonly(token, generation, credits, frame)
      );
      for (let index = frame; index < frame + credits; index++) {
        const payload = await this.waitSnapshotFrame(token, index);
        const offset = index * 5;
        if (offset < bytes) payload.copy(out, offset, 0, Math.min(5, bytes - offset));
      }
      frame += credits;
    }
    return out;
  }

  private waitSnapshotFrame(token: number, frame: number): Promise<Buffer> {
    const key = `${token}:${frame}`;
    const buffered = this.snapshotBuffers.get(key);
    if (buffered) {
      this.snapshotBuffers.delete(key);
      return Promise.resolve(buffered);
    }
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.snapshotWaiters.delete(key);
        reject(new Error(`快照帧 ${frame} 超时`));
      }, Math.max(400, this.options.timeoutMs));
      this.snapshotWaiters.set(key, {
        resolve: (data) => {
          clearTimeout(timer);
          this.snapshotWaiters.delete(key);
          resolve(data);
        },
        reject: (err) => {
          clearTimeout(timer);
          this.snapshotWaiters.delete(key);
          reject(err);
        }
      });
    });
  }

  private primeSnapshotCache(data: Buffer): void {
    const now = Date.now();
    let offset = 0;
    for (const entry of this.snapshot.entries) {
      const bytes = Buffer.from(data.subarray(offset, offset + entry.len));
      offset += entry.len;
      this.cache.set(`${entry.addr}:${entry.len}`, { data: bytes, time: now });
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
    const data = frame.data;
    if (!data.length) return;
    if (frame.id >= DEFAULT_IDS.snapshotBase && frame.id <= DEFAULT_IDS.snapshotBase + 3) {
      this.handleSnapshotFrame(frame.id, data);
      return;
    }
    if (frame.id !== this.options.responseId) return;
    if (data[0] === 0xd0 || data[0] === 0xd1 || data[0] === 0xd2) {
      const waiter = this.controlWaiter;
      if (!waiter || waiter.code !== data[0]) return;
      if (data[0] === 0xd1 && waiter.slot !== undefined && waiter.slot !== data[1]) return;
      if (data[2] !== 0) waiter.reject(new Error(`快照表命令被拒绝 (status=${data[2]})`));
      else waiter.resolve();
      return;
    }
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

  private handleSnapshotFrame(id: number, data: Buffer): void {
    const parsed = parseSnapshotFrame(data);
    if (!parsed) return;
    const index = parsed.block * 4 + (id - DEFAULT_IDS.snapshotBase);
    const key = `${parsed.token}:${index}`;
    const waiter = this.snapshotWaiters.get(key);
    if (waiter) {
      waiter.resolve(parsed.payload);
      return;
    }
    // 一次授权的多帧可能先于等待者到达，先缓存起来。
    if (this.snapshotBuffers.size < 64) this.snapshotBuffers.set(key, parsed.payload);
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
