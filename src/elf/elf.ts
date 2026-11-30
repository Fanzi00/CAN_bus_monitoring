/** Minimal ELF32/ELF64 little/big endian reader used for AXF symbol extraction. */

export interface ElfSection {
  name: string;
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  info: number;
  addralign: number;
  entsize: number;
  data: Buffer;
}

export class ElfFile {
  readonly sections: ElfSection[] = [];
  readonly is64: boolean;
  readonly littleEndian: boolean;

  constructor(readonly buf: Buffer) {
    if (buf.length < 0x34 || buf.readUInt32BE(0) !== 0x7f454c46) {
      throw new Error('不是有效的 ELF/AXF 文件');
    }
    const cls = buf[4];
    const data = buf[5];
    if (cls !== 1 && cls !== 2) throw new Error('不支持的 ELF 类型');
    this.is64 = cls === 2;
    this.littleEndian = data === 1;
    this.parse();
  }

  private u16(off: number): number {
    return this.littleEndian ? this.buf.readUInt16LE(off) : this.buf.readUInt16BE(off);
  }

  private u32(off: number): number {
    return this.littleEndian ? this.buf.readUInt32LE(off) : this.buf.readUInt32BE(off);
  }

  private u64(off: number): number {
    const lo = this.littleEndian ? this.buf.readUInt32LE(off) : this.buf.readUInt32BE(off + 4);
    const hi = this.littleEndian ? this.buf.readUInt32LE(off + 4) : this.buf.readUInt32BE(off);
    return hi * 0x100000000 + lo;
  }

  private parse(): void {
    let shoff: number;
    let shentsize: number;
    let shnum: number;
    let shstrndx: number;
    if (this.is64) {
      shoff = this.u64(0x28);
      shentsize = this.u16(0x3a);
      shnum = this.u16(0x3c);
      shstrndx = this.u16(0x3e);
    } else {
      shoff = this.u32(0x20);
      shentsize = this.u16(0x2e);
      shnum = this.u16(0x30);
      shstrndx = this.u16(0x32);
    }
    if (shoff <= 0 || shnum <= 0) throw new Error('ELF 缺少节区表');

    const raw: (Omit<ElfSection, 'name' | 'data'> & { nameOff: number })[] = [];
    for (let i = 0; i < shnum; i++) {
      const off = shoff + i * shentsize;
      if (off + shentsize > this.buf.length) break;
      const nameOff = this.u32(off);
      const type = this.u32(off + 4);
      const flags = this.is64 ? this.u64(off + 8) : this.u32(off + 8);
      const addr = this.is64 ? this.u64(off + 16) : this.u32(off + 12);
      const offset = this.is64 ? this.u64(off + 24) : this.u32(off + 16);
      const size = this.is64 ? this.u64(off + 32) : this.u32(off + 20);
      const link = this.u32(off + (this.is64 ? 40 : 24));
      const info = this.u32(off + (this.is64 ? 44 : 28));
      const addralign = this.is64 ? this.u64(off + 48) : this.u32(off + 32);
      const entsize = this.is64 ? this.u64(off + 56) : this.u32(off + 36);
      raw.push({ nameOff, type, flags, addr, offset, size, link, info, addralign, entsize });
    }

    const shstr = raw[shstrndx];
    const nameBuf = shstr && shstr.offset + shstr.size <= this.buf.length
      ? this.buf.subarray(shstr.offset, shstr.offset + shstr.size)
      : Buffer.alloc(0);

    for (const s of raw) {
      const name = readCString(nameBuf, s.nameOff);
      const data = s.offset + s.size <= this.buf.length
        ? this.buf.subarray(s.offset, s.offset + s.size)
        : Buffer.alloc(0);
      const { nameOff: _nameOff, ...rest } = s;
      this.sections.push({ ...rest, name, data });
    }
  }

  section(name: string): ElfSection | undefined {
    return this.sections.find((s) => s.name === name);
  }

  sectionData(name: string): Buffer | undefined {
    return this.section(name)?.data;
  }
}

export function readCString(buf: Buffer, off: number): string {
  if (off < 0 || off >= buf.length) return '';
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end < 0 ? buf.length : end);
}
