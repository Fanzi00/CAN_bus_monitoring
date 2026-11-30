/** DWARF type graph + global variable index. */
import { ElfFile } from '../elf/elf';
import { DW_AT, DW_TAG, Die, DwarfInfo, CompileUnit } from './dwarf';

export interface BaseType {
  kind: 'base';
  name: string;
  size: number;
  encoding: number;
}

export interface PointerType {
  kind: 'pointer' | 'reference';
  name: string;
  size: number;
  target?: TypeInfo;
}

export interface ArrayType {
  kind: 'array';
  name: string;
  size: number;
  elem: TypeInfo;
  counts: number[];
}

export interface MemberInfo {
  name: string;
  type: TypeInfo;
  offset: number;
  bitSize?: number;
  bitOffset?: number;
}

export interface StructType {
  kind: 'struct' | 'union';
  name: string;
  size: number;
  members: MemberInfo[];
}

export interface EnumType {
  kind: 'enum';
  name: string;
  size: number;
  base?: TypeInfo;
  values: Map<string, string>;
}

export interface TypedefType {
  kind: 'typedef' | 'qualifier';
  name: string;
  size: number;
  underlying: TypeInfo;
}

export interface VoidType {
  kind: 'void';
  name: 'void';
  size: 0;
}

export interface FunctionType {
  kind: 'function';
  name: string;
  size: 0;
}

export interface UnknownType {
  kind: 'unknown';
  name: string;
  size: number;
}

export type TypeInfo =
  | BaseType
  | PointerType
  | ArrayType
  | StructType
  | EnumType
  | TypedefType
  | VoidType
  | FunctionType
  | UnknownType;

export interface GlobalVar {
  name: string;
  addr: number;
  type: TypeInfo;
  cuName: string;
  external: boolean;
  file: string;
}

const ENCODING = {
  address: 0x01,
  boolean: 0x02,
  complexFloat: 0x03,
  float: 0x04,
  signed: 0x05,
  signedChar: 0x06,
  unsigned: 0x07,
  unsignedChar: 0x08
};

function typeName(t: TypeInfo): string {
  switch (t.kind) {
    case 'typedef':
    case 'qualifier':
      return t.name;
    case 'base':
    case 'struct':
    case 'union':
    case 'enum':
      return t.name || '<anonymous>';
    case 'pointer':
    case 'reference':
      return `${t.target ? typeName(t.target) : 'void'} *`;
    case 'array':
      return `${typeName(t.elem)}[${t.counts.join('][')}]`;
    case 'void':
      return 'void';
    case 'function':
      return t.name || 'function';
    default:
      return t.name || '<unknown>';
  }
}

export function displayTypeName(t: TypeInfo): string {
  return typeName(t);
}

export function isAggregate(t: TypeInfo): boolean {
  return t.kind === 'struct' || t.kind === 'union' || t.kind === 'array' || t.kind === 'pointer' || t.kind === 'reference';
}

export class DwarfSymbols {
  readonly globals: GlobalVar[] = [];
  readonly duplicates: string[] = [];
  private readonly dieByOffset = new Map<number, Die>();
  private readonly typeCache = new Map<number, TypeInfo>();
  private readonly globalsByName = new Map<string, GlobalVar>();

  constructor(
    readonly elf: ElfFile,
    readonly dwarf: DwarfInfo
  ) {
    for (const unit of dwarf.units) {
      for (const die of walk(unit.root)) this.dieByOffset.set(die.offset, die);
    }
    this.collectGlobals();
  }

  static load(buf: Buffer): DwarfSymbols {
    const elf = new ElfFile(buf);
    return new DwarfSymbols(elf, new DwarfInfo(elf));
  }

  findGlobal(name: string): GlobalVar | undefined {
    return this.globalsByName.get(name);
  }

  resolve(offset: number | undefined): TypeInfo {
    if (offset === undefined) return { kind: 'void', name: 'void', size: 0 };
    const cached = this.typeCache.get(offset);
    if (cached) return cached;
    const die = this.dieByOffset.get(offset);
    if (!die) return { kind: 'unknown', name: '<missing type>', size: 0 };
    const t = this.buildType(die);
    this.typeCache.set(offset, t);
    return t;
  }

  private buildType(die: Die): TypeInfo {
    const byteSize = die.num(DW_AT.byteSize) ?? 0;
    switch (die.tag) {
      case DW_TAG.baseType: {
        return {
          kind: 'base',
          name: die.str(DW_AT.name) ?? '<base>',
          size: byteSize || 1,
          encoding: die.num(DW_AT.encoding) ?? ENCODING.unsigned
        };
      }
      case DW_TAG.pointerType:
      case DW_TAG.referenceType:
      case DW_TAG.rvalueReferenceType:
      case DW_TAG.ptrToMemberType: {
        const t: PointerType = {
          kind: die.tag === DW_TAG.pointerType || die.tag === DW_TAG.ptrToMemberType ? 'pointer' : 'reference',
          name: '',
          size: byteSize || die.cu.addrSize
        };
        this.typeCache.set(die.offset, t);
        t.target = this.resolve(die.ref(DW_AT.type));
        t.name = `${typeName(t.target)} *`;
        return t;
      }
      case DW_TAG.arrayType: {
        const t: ArrayType = { kind: 'array', name: '', size: 0, elem: undefined as unknown as TypeInfo, counts: [] };
        this.typeCache.set(die.offset, t);
        t.elem = this.resolve(die.ref(DW_AT.type));
        for (const child of die.children) {
          if (child.tag !== DW_TAG.subrangeType) continue;
          const ub = child.num(DW_AT.upperBound);
          const count = child.num(DW_AT.count);
          if (count !== undefined) t.counts.push(count);
          else if (ub !== undefined) t.counts.push(ub + 1);
          else t.counts.push(1);
        }
        if (t.counts.length === 0) t.counts.push(1);
        t.size = t.elem.size * t.counts.reduce((a, b) => a * b, 1);
        t.name = `${typeName(t.elem)}[${t.counts.join('][')}]`;
        return t;
      }
      case DW_TAG.structureType:
      case DW_TAG.classType:
      case DW_TAG.unionType: {
        const t: StructType = {
          kind: die.tag === DW_TAG.unionType ? 'union' : 'struct',
          name: die.str(DW_AT.name) ?? '<anonymous>',
          size: byteSize,
          members: []
        };
        this.typeCache.set(die.offset, t);
        for (const child of die.children) {
          if (child.tag === DW_TAG.member) {
            const memberType = this.resolve(child.ref(DW_AT.type));
            const offset = decodeMemberOffset(child);
            const member: MemberInfo = { name: child.str(DW_AT.name) ?? '<anonymous>', type: memberType, offset };
            const bitSize = child.num(DW_AT.bitSize);
            if (bitSize !== undefined && bitSize > 0) {
              member.bitSize = bitSize;
              const dataBitOffset = child.num(DW_AT.dataBitOffset);
              if (dataBitOffset !== undefined) member.bitOffset = dataBitOffset;
              else {
                const msb = child.num(DW_AT.bitOffset);
                if (msb !== undefined) member.bitOffset = memberType.size * 8 - msb - bitSize;
              }
            }
            t.members.push(member);
          } else if (child.tag === DW_TAG.inheritance) {
            const base = this.resolve(child.ref(DW_AT.type));
            const baseOffset = decodeMemberOffset(child);
            if (base.kind === 'struct' || base.kind === 'union') {
              for (const m of base.members) {
                t.members.push({ ...m, offset: m.offset + baseOffset, name: m.name });
              }
            }
          }
        }
        return t;
      }
      case DW_TAG.enumerationType: {
        const t: EnumType = {
          kind: 'enum',
          name: die.str(DW_AT.name) ?? '<anonymous enum>',
          size: byteSize,
          values: new Map()
        };
        this.typeCache.set(die.offset, t);
        t.base = this.resolve(die.ref(DW_AT.type));
        if (!t.size) t.size = t.base.size || 4;
        for (const child of die.children) {
          if (child.tag !== DW_TAG.enumerator) continue;
          const name = child.str(DW_AT.name);
          const value = child.num(DW_AT.constValue);
          if (name !== undefined && value !== undefined) t.values.set(String(value), name);
        }
        return t;
      }
      case DW_TAG.typedef:
      case DW_TAG.constType:
      case DW_TAG.volatileType:
      case DW_TAG.restrictType:
      case DW_TAG.atomicType: {
        const rawName = die.str(DW_AT.name) ?? '';
        const kind = die.tag === DW_TAG.typedef ? 'typedef' : 'qualifier';
        const t: TypedefType = { kind, name: rawName, size: 0, underlying: undefined as unknown as TypeInfo };
        this.typeCache.set(die.offset, t);
        t.underlying = this.resolve(die.ref(DW_AT.type));
        t.size = t.underlying.size;
        const prefix = die.tag === DW_TAG.constType ? 'const ' : die.tag === DW_TAG.volatileType ? 'volatile ' : die.tag === DW_TAG.restrictType ? 'restrict ' : '';
        t.name = rawName || `${prefix}${typeName(t.underlying)}`;
        return t;
      }
      case DW_TAG.subroutineType: {
        const name = die.str(DW_AT.name) ?? 'function';
        return { kind: 'function', name, size: 0 };
      }
      case DW_TAG.unspecifiedType:
        return { kind: 'unknown', name: die.str(DW_AT.name) ?? '<unspecified>', size: byteSize };
      default: {
        const name = die.str(DW_AT.name) ?? `tag 0x${die.tag.toString(16)}`;
        return { kind: 'unknown', name, size: byteSize };
      }
    }
  }

  private collectGlobals(): void {
    for (const unit of this.dwarf.units) {
      for (const die of unit.root.children) {
        if (die.tag !== DW_TAG.variable) continue;
        const name = die.str(DW_AT.name);
        if (!name || name.startsWith('$$') || name.startsWith('__')) continue;
        if (die.flag(DW_AT.declaration)) continue;
        const loc = die.block(DW_AT.location);
        if (!loc) continue;
        const addr = this.decodeLocation(unit, loc);
        if (addr === undefined) continue;
        const type = this.resolve(die.ref(DW_AT.type));
        if (type.kind === 'void' || type.kind === 'function') continue;
        const file = unit.name ? unit.name.split(/[\\/]/).pop() ?? '' : '';
        const g: GlobalVar = {
          name,
          addr,
          type,
          cuName: unit.name,
          external: die.flag(DW_AT.external),
          file
        };
        if (this.globalsByName.has(name)) {
          this.duplicates.push(name);
          continue;
        }
        this.globalsByName.set(name, g);
        this.globals.push(g);
      }
    }
    this.globals.sort((a, b) => a.name.localeCompare(b.name));
  }

  private decodeLocation(unit: CompileUnit, expr: Buffer): number | undefined {
    if (!expr.length) return undefined;
    const op = expr[0];
    if (op === 0x03) {
      let value = 0;
      const size = Math.min(unit.addrSize, expr.length - 1);
      for (let i = size - 1; i >= 0; i--) value = value * 256 + expr[1 + i];
      return value;
    }
    if (op === 0x10) {
      let idx = 1;
      let value = 0;
      let shift = 0;
      while (idx < expr.length) {
        const b = expr[idx++];
        value += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      return value;
    }
    if (op === 0xa1 || op === 0xfb) {
      let idx = 1;
      let value = 0;
      let shift = 0;
      while (idx < expr.length) {
        const b = expr[idx++];
        value += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      return this.dwarf.addressFromIndex(unit, value);
    }
    return undefined;
  }
}

function decodeMemberOffset(die: Die): number {
  const v = die.attr(DW_AT.dataMemberLocation);
  if (!v) return 0;
  if (v.kind === 'num') return v.value;
  if (v.kind === 'block') {
    const b = v.value;
    let i = 0;
    const op = b[i++];
    if (op === 0x23) {
      let value = 0;
      let shift = 0;
      while (i < b.length) {
        const byte = b[i++];
        value += (byte & 0x7f) * Math.pow(2, shift);
        if ((byte & 0x80) === 0) break;
        shift += 7;
      }
      return value;
    }
    if (op === 0x10 || op === 0x08) {
      let value = b[i++];
      if (op === 0x08) return value;
      return value;
    }
  }
  return 0;
}

function* walk(die: Die): Generator<Die> {
  yield die;
  for (const child of die.children) yield* walk(child);
}
