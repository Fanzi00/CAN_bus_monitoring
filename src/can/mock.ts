/** In-process target simulator used for tests and UI demos (no hardware). */
import * as fs from 'fs';
import { AdapterInfo, CanTransport, CanTransportOptions, FrameHandler } from './types';
import { MON, checksum, parseReadAck } from '../monitor/protocol';

export class MockTransport implements CanTransport {
  private memory = new Map<number, number>();
  private readonly requestId = 0x7f0;
  private readonly responseId = 0x7f1;
  private readonly tableId = 0x7f2;
  private tableCount = 0;
  private tableGeneration = 0;
  private table: Array<{ addr: number; len: number }> = [];
  private snapshotCursor = 0;
  private snapshotConfigured = false;

  constructor(
    private readonly opts: CanTransportOptions,
    private readonly onFrame: FrameHandler
  ) {}

  async open(): Promise<AdapterInfo> {
    if (this.opts.mockMemoryFile && fs.existsSync(this.opts.mockMemoryFile)) {
      const raw = JSON.parse(fs.readFileSync(this.opts.mockMemoryFile, 'utf8')) as Record<string, unknown>;
      for (const [key, value] of Object.entries(raw)) {
        if (!/^0x[0-9a-f]+$/i.test(key)) continue;
        const addr = parseInt(key, 16);
        if (typeof value === 'number') this.memory.set(addr, value & 0xff);
        else if (Array.isArray(value)) value.forEach((b, i) => this.memory.set(addr + i, Number(b) & 0xff));
        else if (typeof value === 'string') {
          for (let i = 0; i < value.length; i++) this.memory.set(addr + i, value.charCodeAt(i) & 0xff);
        }
      }
    }
    return { description: 'Mock CAN (模拟目标)', deviceType: 0, channel: 0, bitrate: 250000 };
  }

  async close(): Promise<void> {
    // nothing
  }

  setMemory(addr: number, bytes: number[]): void {
    bytes.forEach((b, i) => this.memory.set(addr + i, b & 0xff));
  }

  async send(id: number, data: Buffer): Promise<void> {
    if (id === this.requestId) setTimeout(() => this.handle(data), 1);
    else if (id === this.tableId) setTimeout(() => this.handleEntry(data), 1);
  }

  /** 表条目走单独的 CAN ID（与固件 MON_TABLE_ID 一致）。 */
  private handleEntry(data: Buffer): void {
    if (this.tableCount === 0 || data[6] !== this.tableGeneration) return;
    const slot = data[0] | ((data[5] & 0x80) << 1);
    const len = data[5] & 0x07;
    const addr = data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24);
    const status = len === 1 || len === 2 || len === 4 ? 0 : 2;
    if (status === 0 && this.table[slot]) this.table[slot] = { addr, len };
    this.reply(this.responseId, [0xd1, slot & 0xff, status, this.tableGeneration, len, data[5], 3, 0]);
  }

  private reply(id: number, bytes: number[]): void {
    const frame = Buffer.from(bytes);
    frame[7] = checksum(frame, 7);
    this.onFrame({ id, data: frame, ext: false });
  }

  private handle(data: Buffer): void {
    const seq = data[1];
    switch (data[0]) {
      case MON.cmdRead: {
        const addr = data[2] | (data[3] << 8) | (data[4] << 16) | (data[5] << 24);
        const len = data[6];
        const value = (this.memory.get(addr) ?? 0) | ((this.memory.get(addr + 1) ?? 0) << 8);
        this.reply(this.responseId, [
          MON.ackRead,
          seq,
          len,
          0,
          value & 0xff,
          (value >> 8) & 0xff,
          (addr ^ (addr >>> 8) ^ (addr >>> 16) ^ (addr >>> 24)) & 0xff,
          0
        ]);
        break;
      }
      case MON.cmdNativeWrite1:
      case MON.cmdNativeWrite2:
      case MON.cmdNativeWrite4: {
        const packed = data[2] | (data[3] << 8);
        const base = packed & 0x8000 ? 0x2007c000 : 0x10000000;
        const addr = base + (packed & 0x7fff);
        const len = data[0] === MON.cmdNativeWrite1 ? 1 : data[0] === MON.cmdNativeWrite2 ? 2 : 4;
        for (let i = 0; i < len; i++) this.memory.set(addr + i, data[4 + i]);
        this.reply(this.responseId, [MON.ackWrite, seq, 0, len, data[0], data[2], data[3], 0]);
        break;
      }
      case MON.cmdInfo:
        this.reply(this.responseId, [
          MON.ackInfo,
          seq,
          0x3e,
          0x09,
          0x26,
          0x20,
          0xc0 | 3,
          0
        ]);
        break;
      case MON.cmdOpen:
      case MON.cmdClose:
        break;
      case MON.cmdTableBegin: {
        this.tableGeneration = data[2];
        this.tableCount = (data[3] | ((data[6] & 0x80) << 1)) + 1;
        this.table = new Array(this.tableCount).fill(undefined).map(() => ({ addr: 0, len: 0 }));
        this.snapshotConfigured = false;
        this.snapshotCursor = 0;
        this.reply(this.responseId, [0xd0, seq, 0, this.tableGeneration, (this.tableCount - 1) & 0xff, (this.tableCount - 1) >> 8, 3, 0]);
        break;
      }
      case MON.cmdTableCommit:
        this.snapshotConfigured = true;
        this.snapshotCursor = 0;
        this.reply(this.responseId, [0xd2, seq, 0, this.tableGeneration, (this.tableCount - 1) & 0xff, (this.tableCount - 1) >> 8, 3, 0]);
        break;
      case MON.cmdSnapshotReadonly: {
        if (!this.snapshotConfigured) return;
        const token = data[1];
        const credits = data[3];
        const firstFrame = data[4] | ((data[6] & 0x80) << 1);
        if (firstFrame === 0) this.snapshotCursor = 0;
        if (firstFrame !== this.snapshotCursor) return;
        const payload = Buffer.alloc(this.table.reduce((sum, e) => sum + e.len, 0));
        let offset = 0;
        for (const entry of this.table) {
          for (let i = 0; i < entry.len; i++) payload[offset++] = this.memory.get(entry.addr + i) ?? 0;
        }
        const frames = Math.ceil(payload.length / 5);
        for (let i = 0; i < credits && this.snapshotCursor < frames; i++) {
          const frame = this.snapshotCursor++;
          const tx = Buffer.alloc(8);
          tx[0] = token;
          tx[1] = frame & 0x3f;
          tx[2] = (frame >> 6) & 0x01;
          payload.copy(tx, 3, frame * 5, Math.min(payload.length, frame * 5 + 5));
          tx[7] = checksum(tx, 7);
          this.onFrame({ id: 0x7f4 + (frame & 3), data: tx, ext: false });
        }
        break;
      }
      default:
        break;
    }
  }

  /** Used by tests to confirm a reply was parsed as a read ack. */
  static validateReadAck(data: Buffer): boolean {
    return !!parseReadAck(data);
  }
}
