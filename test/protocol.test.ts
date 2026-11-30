import { describe, expect, it } from 'vitest';
import {
  MON,
  buildInfo,
  buildNativeWrite,
  buildRead,
  checksum,
  crc16Table,
  packNativeAddress,
  parseInfoAck,
  parseReadAck,
  parseWriteAck,
  withChecksum
} from '../src/monitor/protocol';

function ack(command: number, seq: number, rest: number[]): Buffer {
  const bytes = [command, seq, ...rest];
  return withChecksum(bytes);
}

describe('monitor protocol', () => {
  it('builds read requests with the agent checksum', () => {
    const frame = buildRead(7, 0x2007edcc, 2);
    expect(frame.length).toBe(8);
    expect(frame[0]).toBe(MON.cmdRead);
    expect(frame[1]).toBe(7);
    expect(frame[2]).toBe(0xcc);
    expect(frame[3]).toBe(0xed);
    expect(frame[4]).toBe(0x07);
    expect(frame[5]).toBe(0x20);
    expect(frame[6]).toBe(2);
    expect(frame[7]).toBe(checksum(frame, 7));
  });

  it('parses read acknowledgements', () => {
    const frame = ack(MON.ackRead, 7, [2, 0, 0x34, 0x12, 0x21]);
    const parsed = parseReadAck(frame);
    expect(parsed).toEqual({ seq: 7, len: 2, status: 0, value: 0x1234, addrXor: 0x21 });
  });

  it('rejects corrupted read acknowledgements', () => {
    const frame = ack(MON.ackRead, 7, [2, 0, 1, 0, 0]);
    frame[7] = (frame[7] + 1) & 0xff;
    expect(parseReadAck(frame)).toBeUndefined();
  });

  it('packs native write addresses for both LPC17xx RAM regions', () => {
    expect(packNativeAddress(0x10000000, 1)).toBe(0x0000);
    expect(packNativeAddress(0x10000004, 4)).toBe(0x0004);
    expect(packNativeAddress(0x2007c004, 2)).toBe(0x8004);
    expect(packNativeAddress(0x20000000, 1)).toBeUndefined();
  });

  it('builds native writes and parses their ack', () => {
    const frame = buildNativeWrite(9, 0x2007edcc, Buffer.from([0x11, 0x22, 0x33, 0x44]));
    expect(frame[0]).toBe(MON.cmdNativeWrite4);
    expect(frame[2] | (frame[3] << 8)).toBe(0x8000 | 0x2dcc);
    expect(frame.subarray(4, 8)).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));
    const parsed = parseWriteAck(ack(MON.ackWrite, 9, [0, 4, MON.cmdNativeWrite4, 0xcc, 0x2d]));
    expect(parsed?.status).toBe(0);
    expect(parsed?.len).toBe(4);
  });

  it('parses info responses including protocol and ram profile', () => {
    const frame = ack(MON.ackInfo, 1, [0x3e, 0x09, 0x26, 0x20, 0xc3]);
    const info = parseInfoAck(frame);
    expect(info?.version).toBe(0x2026093e);
    expect(info?.protocol).toBe(3);
    expect(info?.ramProfile).toBe(0);
  });

  it('builds session frames with KXMON', () => {
    const frame = buildInfo(3);
    expect(frame.subarray(2, 7).toString('ascii')).toBe('KXMON');
    expect(frame[7]).toBe(checksum(frame, 7));
  });

  it('computes a stable CRC for the monitor table', () => {
    const crc = crc16Table([
      { slot: 0, addr: 0x10000000, len: 1 },
      { slot: 1, addr: 0x2007edcc, len: 2 }
    ], 3);
    expect(crc).toBeGreaterThan(0);
    expect(crc16Table([], 3)).toBe(0xffff);
  });
});
