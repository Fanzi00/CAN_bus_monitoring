/** Small DWARF 2-5 parser covering the attributes needed for variable inspection. */
import { ElfFile, readCString } from '../elf/elf';

export const DW_TAG = {
  arrayType: 0x01,
  classType: 0x02,
  enumerationType: 0x04,
  formalParameter: 0x05,
  member: 0x0d,
  pointerType: 0x0f,
  referenceType: 0x10,
  compileUnit: 0x11,
  structureType: 0x13,
  subroutineType: 0x15,
  typedef: 0x16,
  unionType: 0x17,
  inheritance: 0x1c,
  ptrToMemberType: 0x1f,
  subrangeType: 0x21,
  baseType: 0x24,
  constType: 0x26,
  enumerator: 0x28,
  variable: 0x34,
  volatileType: 0x35,
  restrictType: 0x37,
  rvalueReferenceType: 0x42,
  unspecifiedType: 0x3d,
  atomicType: 0x47
} as const;

export const DW_AT = {
  location: 0x02,
  name: 0x03,
  byteSize: 0x0b,
  bitOffset: 0x0c,
  bitSize: 0x0d,
  constValue: 0x1c,
  lowerBound: 0x22,
  upperBound: 0x2f,
  count: 0x37,
  dataMemberLocation: 0x38,
  declaration: 0x3c,
  encoding: 0x3e,
  external: 0x3f,
  specification: 0x47,
  type: 0x49,
  dataBitOffset: 0x6b,
  strOffsetsBase: 0x72,
  addrBase: 0x73
} as const;

const DW_FORM = {
  addr: 0x01,
  block2: 0x03,
  block4: 0x04,
  data2: 0x05,
  data4: 0x06,
  data8: 0x07,
  string: 0x08,
  block: 0x09,
  block1: 0x0a,
  data1: 0x0b,
  flag: 0x0c,
  sdata: 0x0d,
  strp: 0x0e,
  udata: 0x0f,
  refAddr: 0x10,
  ref1: 0x11,
  ref2: 0x12,
  ref4: 0x13,
  ref8: 0x14,
  refUdata: 0x15,
  indirect: 0x16,
  secOffset: 0x17,
  exprloc: 0x18,
  flagPresent: 0x19,
  strx: 0x1a,
  addrx: 0x1b,
  refSup4: 0x1c,
  strpSup: 0x1d,
  data16: 0x1e,
  lineStrp: 0x1f,
  refSig8: 0x20,
  implicitConst: 0x21,
  loclistx: 0x22,
  rnglistx: 0x23,
  refSup8: 0x24,
  strx1: 0x25,
  strx2: 0x26,
  strx3: 0x27,
  strx4: 0x28,
  addrx1: 0x29,
  addrx2: 0x2a,
  addrx3: 0x2b,
  addrx4: 0x2c
} as const;

export type AttrValue =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'ref'; value: number }
  | { kind: 'flag'; value: boolean }
  | { kind: 'block'; value: Buffer }
  | { kind: 'strx'; index: number }
  | { kind: 'addrx'; index: number };

export class Die {
  attrs = new Map<number, AttrValue>();
  children: Die[] = [];
  parent?: Die;
  constructor(
    readonly tag: number,
    readonly offset: number,
    readonly cu: CompileUnit
  ) {}

  attr(at: number): AttrValue | undefined {
    return this.attrs.get(at);
  }

  ref(at: number): number | undefined {
    const v = this.attrs.get(at);
    return v && v.kind === 'ref' ? v.value : undefined;
  }

  num(at: number): number | undefined {
    const v = this.attrs.get(at);
    return v && v.kind === 'num' ? v.value : undefined;
  }

  str(at: number): string | undefined {
    const v = this.attrs.get(at);
    return v && v.kind === 'str' ? v.value : undefined;
  }

  block(at: number): Buffer | undefined {
    const v = this.attrs.get(at);
    return v && v.kind === 'block' ? v.value : undefined;
  }

  flag(at: number): boolean {
    const v = this.attrs.get(at);
    return !!v && (v.kind === 'flag' ? v.value : v.kind === 'num' ? v.value !== 0 : false);
  }
}

export interface CompileUnit {
  offset: number;
  end: number;
  version: number;
  addrSize: number;
  offsetSize: number;
  abbrevOffset: number;
  root: Die;
  name: string;
  compDir: string;
  strOffsetsBase: number;
  addrBase: number;
}

class Cursor {
  constructor(
    readonly buf: Buffer,
    public off: number,
    readonly end: number,
    readonly little: boolean
  ) {}

  private need(n: number): void {
    if (this.off + n > this.end) throw new Error('DWARF 数据越界');
  }

  u8(): number {
    this.need(1);
    return this.buf[this.off++];
  }

  u16(): number {
    this.need(2);
    const v = this.little ? this.buf.readUInt16LE(this.off) : this.buf.readUInt16BE(this.off);
    this.off += 2;
    return v;
  }

  u24(): number {
    this.need(3);
    return this.little
      ? this.buf[this.off] | (this.buf[this.off + 1] << 8) | (this.buf[this.off + 2] << 16)
      : (this.buf[this.off] << 16) | (this.buf[this.off + 1] << 8) | this.buf[this.off + 2];
  }

  u32(): number {
    this.need(4);
    const v = this.little ? this.buf.readUInt32LE(this.off) : this.buf.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }

  u64(): number {
    this.need(8);
    const lo = this.little ? this.buf.readUInt32LE(this.off) : this.buf.readUInt32BE(this.off + 4);
    const hi = this.little ? this.buf.readUInt32LE(this.off + 4) : this.buf.readUInt32BE(this.off);
    this.off += 8;
    return hi * 0x100000000 + lo;
  }

  uleb(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
    throw new Error('非法 ULEB128');
  }

  sleb(): number {
    let result = 0;
    let shift = 0;
    let b = 0;
    do {
      b = this.u8();
      result |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    if (shift < 32 && b & 0x40) result |= -(1 << shift);
    return result;
  }

  bytes(n: number): Buffer {
    this.need(n);
    const out = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return out;
  }

  cstr(): string {
    const end = this.buf.indexOf(0, this.off);
    if (end < 0 || end >= this.end) throw new Error('非法 DWARF 字符串');
    const s = this.buf.toString('utf8', this.off, end);
    this.off = end + 1;
    return s;
  }
}

interface AbbrevSpec {
  at: number;
  form: number;
  implicit?: number;
}

interface Abbrev {
  tag: number;
  children: boolean;
  attrs: AbbrevSpec[];
}

export class DwarfInfo {
  readonly units: CompileUnit[] = [];
  private readonly abbrevCache = new Map<number, Map<number, Abbrev>>();
  private readonly debugStr?: Buffer;
  private readonly debugStrOffsets?: Buffer;
  private readonly debugAddr?: Buffer;

  constructor(private readonly elf: ElfFile) {
    this.debugStr = elf.sectionData('.debug_str');
    this.debugStrOffsets = elf.sectionData('.debug_str_offsets');
    this.debugAddr = elf.sectionData('.debug_addr');
    this.parseUnits();
  }

  private parseUnits(): void {
    const info = this.elf.sectionData('.debug_info');
    const abbrev = this.elf.sectionData('.debug_abbrev');
    if (!info || !abbrev) throw new Error('AXF 中没有 DWARF 调试信息');
    const little = this.elf.littleEndian;
    let off = 0;
    while (off + 11 < info.length) {
      const cur = new Cursor(info, off, info.length, little);
      const start = off;
      let length = cur.u32();
      let offsetSize = 4;
      if (length === 0xffffffff) {
        length = cur.u64();
        offsetSize = 8;
      }
      if (length === 0) break;
      const end = cur.off + length;
      if (end > info.length) break;
      const version = cur.u16();
      let addrSize = 4;
      let abbrevOffset = 0;
      if (version >= 5) {
        const unitType = cur.u8();
        addrSize = cur.u8();
        abbrevOffset = cur.u32();
        if (unitType === 0x02 || unitType === 0x06) {
          cur.u64();
          cur.u64();
        }
      } else {
        abbrevOffset = cur.u32();
        addrSize = cur.u8();
      }

      const unit: CompileUnit = {
        offset: start,
        end,
        version,
        addrSize,
        offsetSize,
        abbrevOffset,
        root: undefined as unknown as Die,
        name: '',
        compDir: '',
        strOffsetsBase: 0,
        addrBase: 0
      };
      const table = this.abbrevTable(abbrev, abbrevOffset);
      const root = this.parseDie(cur, unit, table, undefined);
      if (!root) break;
      unit.root = root;
      unit.name = root.str(DW_AT.name) ?? '';
      unit.compDir = root.str(0x1b) ?? '';
      unit.strOffsetsBase = root.num(DW_AT.strOffsetsBase) ?? 0;
      unit.addrBase = root.num(DW_AT.addrBase) ?? 0;
      this.finalizeUnit(unit);
      this.units.push(unit);
      off = end;
    }
  }

  private abbrevTable(buf: Buffer, offset: number): Map<number, Abbrev> {
    const cached = this.abbrevCache.get(offset);
    if (cached) return cached;
    const table = new Map<number, Abbrev>();
    const cur = new Cursor(buf, offset, buf.length, this.elf.littleEndian);
    for (;;) {
      const code = cur.uleb();
      if (code === 0) break;
      const tag = cur.uleb();
      const children = cur.u8() !== 0;
      const attrs: AbbrevSpec[] = [];
      for (;;) {
        const at = cur.uleb();
        const form = cur.uleb();
        if (at === 0 && form === 0) break;
        let implicit: number | undefined;
        if (form === DW_FORM.implicitConst) implicit = cur.sleb();
        attrs.push({ at, form, implicit });
      }
      table.set(code, { tag, children, attrs });
    }
    this.abbrevCache.set(offset, table);
    return table;
  }

  private parseDie(
    cur: Cursor,
    unit: CompileUnit,
    table: Map<number, Abbrev>,
    parent: Die | undefined
  ): Die | undefined {
    const offset = cur.off;
    const code = cur.uleb();
    if (code === 0) return undefined;
    const ab = table.get(code);
    if (!ab) throw new Error(`未知 DWARF abbrev 码 ${code} @0x${offset.toString(16)}`);
    const die = new Die(ab.tag, offset, unit);
    die.parent = parent;
    for (const spec of ab.attrs) {
      die.attrs.set(spec.at, this.readForm(cur, unit, spec, ab.tag));
    }
    if (ab.children) {
      while (cur.off < unit.end) {
        const child = this.parseDie(cur, unit, table, die);
        if (!child) break;
        die.children.push(child);
      }
    }
    return die;
  }

  private readForm(cur: Cursor, unit: CompileUnit, spec: AbbrevSpec, _tag: number): AttrValue {
    let form = spec.form;
    if (form === DW_FORM.indirect) form = cur.uleb();
    switch (form) {
      case DW_FORM.addr:
        return { kind: 'num', value: this.readSized(cur, unit.addrSize) };
      case DW_FORM.data1:
        return { kind: 'num', value: cur.u8() };
      case DW_FORM.data2:
        return { kind: 'num', value: cur.u16() };
      case DW_FORM.data4:
        return { kind: 'num', value: cur.u32() };
      case DW_FORM.data8:
        return { kind: 'num', value: cur.u64() };
      case DW_FORM.udata:
        return { kind: 'num', value: cur.uleb() };
      case DW_FORM.sdata:
        return { kind: 'num', value: cur.sleb() };
      case DW_FORM.implicitConst:
        return { kind: 'num', value: spec.implicit ?? 0 };
      case DW_FORM.string:
        return { kind: 'str', value: cur.cstr() };
      case DW_FORM.strp:
      case DW_FORM.lineStrp: {
        const off = cur.u32();
        return { kind: 'str', value: this.debugStr ? readCString(this.debugStr, off) : '' };
      }
      case DW_FORM.flag:
        return { kind: 'flag', value: cur.u8() !== 0 };
      case DW_FORM.flagPresent:
        return { kind: 'flag', value: true };
      case DW_FORM.block1: {
        const len = cur.u8();
        return { kind: 'block', value: cur.bytes(len) };
      }
      case DW_FORM.block2: {
        const len = cur.u16();
        return { kind: 'block', value: cur.bytes(len) };
      }
      case DW_FORM.block4: {
        const len = cur.u32();
        return { kind: 'block', value: cur.bytes(len) };
      }
      case DW_FORM.block:
      case DW_FORM.exprloc: {
        const len = cur.uleb();
        return { kind: 'block', value: cur.bytes(len) };
      }
      case DW_FORM.data16:
        return { kind: 'block', value: cur.bytes(16) };
      case DW_FORM.secOffset:
      case DW_FORM.loclistx:
      case DW_FORM.rnglistx:
        return { kind: 'num', value: this.readSized(cur, unit.offsetSize) };
      case DW_FORM.ref1:
        return { kind: 'ref', value: unit.offset + cur.u8() };
      case DW_FORM.ref2:
        return { kind: 'ref', value: unit.offset + cur.u16() };
      case DW_FORM.ref4:
        return { kind: 'ref', value: unit.offset + cur.u32() };
      case DW_FORM.ref8:
        return { kind: 'ref', value: unit.offset + cur.u64() };
      case DW_FORM.refUdata:
        return { kind: 'ref', value: unit.offset + cur.uleb() };
      case DW_FORM.refAddr:
        return { kind: 'ref', value: this.readSized(cur, unit.version === 2 ? unit.addrSize : unit.offsetSize) };
      case DW_FORM.refSig8:
        cur.bytes(8);
        return { kind: 'num', value: 0 };
      case DW_FORM.refSup4:
      case DW_FORM.refSup8:
        return { kind: 'num', value: 0 };
      case DW_FORM.strx:
        return { kind: 'strx', index: cur.uleb() };
      case DW_FORM.strx1:
        return { kind: 'strx', index: cur.u8() };
      case DW_FORM.strx2:
        return { kind: 'strx', index: cur.u16() };
      case DW_FORM.strx3:
        return { kind: 'strx', index: cur.u24() };
      case DW_FORM.strx4:
        return { kind: 'strx', index: cur.u32() };
      case DW_FORM.addrx:
        return { kind: 'addrx', index: cur.uleb() };
      case DW_FORM.addrx1:
        return { kind: 'addrx', index: cur.u8() };
      case DW_FORM.addrx2:
        return { kind: 'addrx', index: cur.u16() };
      case DW_FORM.addrx3:
        return { kind: 'addrx', index: cur.u24() };
      case DW_FORM.addrx4:
        return { kind: 'addrx', index: cur.u32() };
      case DW_FORM.strpSup:
        cur.u32();
        return { kind: 'str', value: '' };
      default:
        throw new Error(`未支持的 DWARF form 0x${form.toString(16)}`);
    }
  }

  private readSized(cur: Cursor, size: number): number {
    if (size === 1) return cur.u8();
    if (size === 2) return cur.u16();
    if (size === 4) return cur.u32();
    if (size === 8) return cur.u64();
    throw new Error(`非法 DWARF 尺寸 ${size}`);
  }

  private finalizeUnit(unit: CompileUnit): void {
    const walk = (die: Die): void => {
      for (const [at, v] of die.attrs) {
        if (v.kind === 'strx') {
          die.attrs.set(at, { kind: 'str', value: this.resolveStrx(unit, v.index) });
        } else if (v.kind === 'addrx') {
          die.attrs.set(at, { kind: 'num', value: this.resolveAddrx(unit, v.index) });
        }
      }
      for (const child of die.children) walk(child);
    };
    walk(unit.root);
  }

  private resolveStrx(unit: CompileUnit, index: number): string {
    if (!this.debugStrOffsets || !this.debugStr) return '';
    const off = unit.strOffsetsBase + index * unit.offsetSize;
    if (off + 4 > this.debugStrOffsets.length) return '';
    const strOff = unit.offsetSize === 8
      ? this.debugStrOffsets.readUInt32LE(off) + this.debugStrOffsets.readUInt32LE(off + 4) * 0x100000000
      : this.debugStrOffsets.readUInt32LE(off);
    return readCString(this.debugStr, strOff);
  }

  private resolveAddrx(unit: CompileUnit, index: number): number {
    if (!this.debugAddr) return 0;
    const off = unit.addrBase + index * unit.addrSize;
    if (off + unit.addrSize > this.debugAddr.length) return 0;
    return this.readSized(new Cursor(this.debugAddr, off, this.debugAddr.length, this.elf.littleEndian), unit.addrSize);
  }

  /** Resolve DW_OP_addrx / DW_OP_GNU_addr_index entries used inside location expressions. */
  addressFromIndex(unit: CompileUnit, index: number): number {
    return this.resolveAddrx(unit, index);
  }
}
