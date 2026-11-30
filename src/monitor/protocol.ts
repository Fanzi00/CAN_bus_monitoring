/** Wire protocol shared with Src/can_monitor_agent.c (v2/v3). */

export const DEFAULT_IDS = {
  request: 0x7f0,
  response: 0x7f1,
  table: 0x7f2,
  snapshotBase: 0x7f4
} as const;

export const MON = {
  cmdRead: 0xa5,
  ackRead: 0x5a,
  cmdOpen: 0xa0,
  cmdClose: 0xa1,
  cmdInfo: 0xad,
  ackInfo: 0xda,
  cmdNativeWrite1: 0xb2,
  cmdNativeWrite2: 0xb3,
  cmdNativeWrite4: 0xb4,
  ackWrite: 0x6a,
  cmdTableBegin: 0xc0,
  cmdTableCommit: 0xc2,
  cmdSnapshotReadonly: 0xc4,
  tableProtocolV3: 3,
  ramLocalBase: 0x10000000,
  ramLocalLimit: 0x10004000,
  ramAhbBase: 0x2007c000,
  ramAhbLimit: 0x20080000
} as const;

export function checksum(bytes: ArrayLike<number>, len = 7): number {
  let sum = 0;
  for (let i = 0; i < len; i++) sum = (sum + (bytes[i] & 0xff)) & 0xff;
  return sum;
}

export function withChecksum(bytes: number[]): Buffer {
  const out = Buffer.from(bytes);
  return Buffer.concat([out, Buffer.from([checksum(out)])]);
}

export interface ReadAck {
  seq: number;
  len: number;
  status: number;
  value: number;
  addrXor: number;
}

export function buildRead(seq: number, addr: number, len: number): Buffer {
  return withChecksum([
    MON.cmdRead,
    seq & 0xff,
    addr & 0xff,
    (addr >>> 8) & 0xff,
    (addr >>> 16) & 0xff,
    (addr >>> 24) & 0xff,
    len & 0xff
  ]);
}

export function parseReadAck(data: Buffer): ReadAck | undefined {
  if (data.length < 8 || data[0] !== MON.ackRead) return undefined;
  if (checksum(data, 7) !== data[7]) return undefined;
  return {
    seq: data[1],
    len: data[2],
    status: data[3],
    value: data[4] | (data[5] << 8),
    addrXor: data[6]
  };
}

export function buildSessionFrame(cmd: number, seq: number): Buffer {
  return withChecksum([cmd, seq & 0xff, 0x4b, 0x58, 0x4d, 0x4f, 0x4e]);
}

export function buildInfo(seq: number): Buffer {
  return buildSessionFrame(MON.cmdInfo, seq);
}

export function buildOpen(seq: number): Buffer {
  return buildSessionFrame(MON.cmdOpen, seq);
}

export function buildClose(seq: number): Buffer {
  return buildSessionFrame(MON.cmdClose, seq);
}

export interface AgentInfo {
  version: number;
  versionText: string;
  protocol: number;
  ramProfile: number;
}

export function parseInfoAck(data: Buffer): AgentInfo | undefined {
  if (data.length < 8 || data[0] !== MON.ackInfo) return undefined;
  if (checksum(data, 7) !== data[7]) return undefined;
  const version =
    (data[2] | (data[3] << 8) | (data[4] << 16) | (data[5] << 24)) >>> 0;
  const hi = data[6];
  return {
    version,
    versionText: version.toString(16).toUpperCase().padStart(8, '0'),
    protocol: hi & 0x0f,
    ramProfile: (hi >> 4) & 0x03
  };
}

/** Pack a RAM address into the 16-bit native-write address form used by B2/B3/B4. */
export function packNativeAddress(addr: number, len: number): number | undefined {
  const ranges: Array<[number, number, number]> = [
    [MON.ramLocalBase, MON.ramLocalLimit, 0x0000],
    [MON.ramAhbBase, MON.ramAhbLimit, 0x8000]
  ];
  for (const [base, limit, flag] of ranges) {
    if (addr >= base && addr + len <= limit) {
      return flag | (addr - base);
    }
  }
  return undefined;
}

export function buildNativeWrite(seq: number, addr: number, data: Buffer): Buffer {
  if (data.length !== 1 && data.length !== 2 && data.length !== 4) {
    throw new Error('原生写入仅支持 1/2/4 字节');
  }
  const packed = packNativeAddress(addr, data.length);
  if (packed === undefined) throw new Error('地址不在可写 RAM 范围内');
  const cmd = data.length === 1 ? MON.cmdNativeWrite1 : data.length === 2 ? MON.cmdNativeWrite2 : MON.cmdNativeWrite4;
  const bytes = [cmd, seq & 0xff, packed & 0xff, (packed >>> 8) & 0xff, 0, 0, 0, 0];
  for (let i = 0; i < data.length; i++) bytes[4 + i] = data[i];
  return withChecksum(bytes);
}

export interface WriteAck {
  seq: number;
  status: number;
  len: number;
  command: number;
}

export function parseWriteAck(data: Buffer): WriteAck | undefined {
  if (data.length < 8 || data[0] !== MON.ackWrite) return undefined;
  if (checksum(data, 7) !== data[7]) return undefined;
  return { seq: data[1], status: data[2], len: data[3], command: data[4] };
}

export function buildTableBegin(seq: number, generation: number, count: number, protocol = 3): Buffer {
  const encoded = (count - 1) & 0xff;
  const high = protocol === 3 ? ((count - 1) >> 8) & 0x01 : 0;
  return withChecksum([MON.cmdTableBegin, seq & 0xff, generation & 0xff, encoded, 0, protocol, high]);
}

export function buildTableEntry(slot: number, addr: number, len: number, generation: number, attempt = 0, protocol = 3): Buffer {
  const slotHigh = protocol === 3 ? (slot >> 8) & 0x01 : 0;
  return withChecksum([
    slot & 0xff,
    addr & 0xff,
    (addr >>> 8) & 0xff,
    (addr >>> 16) & 0xff,
    (addr >>> 24) & 0xff,
    (slotHigh << 7) | ((attempt & 0x0f) << 3) | (len & 0x07),
    generation & 0xff
  ]);
}

export function crc16Table(entries: Array<{ slot: number; addr: number; len: number }>, protocol = 3): number {
  let crc = 0xffff;
  const byte = (value: number): void => {
    crc ^= (value & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  };
  for (const e of entries) {
    byte(e.slot & 0xff);
    if (protocol === 3) byte((e.slot >> 8) & 0xff);
    byte(e.addr & 0xff);
    byte((e.addr >>> 8) & 0xff);
    byte((e.addr >>> 16) & 0xff);
    byte((e.addr >>> 24) & 0xff);
    byte(e.len & 0xff);
  }
  return crc;
}

export function buildTableCommit(seq: number, generation: number, count: number, crc: number, protocol = 3): Buffer {
  const encoded = (count - 1) & 0xff;
  const high = protocol === 3 ? ((count - 1) >> 8) & 0x01 : 0;
  return withChecksum([
    MON.cmdTableCommit,
    seq & 0xff,
    generation & 0xff,
    encoded,
    crc & 0xff,
    (crc >> 8) & 0xff,
    (high << 7) | protocol
  ]);
}

export function buildSnapshotReadonly(
  token: number,
  generation: number,
  credits: number,
  firstFrame: number,
  protocol = 3
): Buffer {
  return withChecksum([
    MON.cmdSnapshotReadonly,
    token & 0xff,
    generation & 0xff,
    Math.max(1, Math.min(4, credits)) & 0xff,
    firstFrame & 0xff,
    0x4b,
    ((protocol === 3 ? ((firstFrame >> 8) & 0x01) << 7 : 0) | protocol)
  ]);
}

export interface SnapshotFrame {
  token: number;
  cycle: number;
  block: number;
  payload: Buffer;
}

export function parseSnapshotFrame(data: Buffer, protocol = 3): SnapshotFrame | undefined {
  if (data.length < 8) return undefined;
  const headerBytes = protocol === 3 ? 3 : 2;
  return {
    token: data[0],
    cycle: (data[1] >> 6) & 0x03,
    block: (data[1] & 0x3f) | (protocol === 3 ? (data[2] << 6) : 0),
    payload: data.subarray(headerBytes, 8)
  };
}
