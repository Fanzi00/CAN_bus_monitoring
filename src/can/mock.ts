/** In-process target simulator used for tests and UI demos (no hardware). */
import * as fs from 'fs';
import { AdapterInfo, CanTransport, CanTransportOptions, FrameHandler } from './types';
import { MON, checksum, parseReadAck } from '../monitor/protocol';

export class MockTransport implements CanTransport {
  private memory = new Map<number, number>();
  private readonly requestId = 0x7f0;
  private readonly responseId = 0x7f1;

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
    if (id !== this.requestId) return;
    setTimeout(() => this.handle(data), 1);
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
      case MON.cmdSnapshotReadonly:
      case MON.cmdTableBegin:
      case MON.cmdTableCommit:
        break;
      default:
        break;
    }
  }

  /** Used by tests to confirm a reply was parsed as a read ack. */
  static validateReadAck(data: Buffer): boolean {
    return !!parseReadAck(data);
  }
}
