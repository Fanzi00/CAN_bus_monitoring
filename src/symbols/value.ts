import { ArrayType, displayTypeName, DwarfSymbols, GlobalVar, MemberInfo, TypeInfo, isAggregate } from '../dwarf/types';

export interface ValueReader {
  read(addr: number, len: number, fresh?: boolean): Promise<Buffer>;
  writeNative(addr: number, data: Buffer): Promise<void>;
}

export interface VarNode {
  name: string;
  type: TypeInfo;
  addr?: number;
  bitSize?: number;
  bitOffset?: number;
  path: string;
}

const MAX_CHILDREN = 256;

export function unwrapType(type: TypeInfo): TypeInfo {
  let t = type;
  for (let depth = 0; depth < 32; depth++) {
    if (t.kind === 'typedef' || t.kind === 'qualifier') {
      t = t.underlying;
      continue;
    }
    return t;
  }
  return t;
}

export function nodeFromGlobal(g: GlobalVar): VarNode {
  return { name: g.name, type: g.type, addr: g.addr, path: g.name };
}

export function childrenOf(node: VarNode): VarNode[] {
  const type = unwrapType(node.type);
  if (node.addr === undefined) return [];
  if (type.kind === 'struct' || type.kind === 'union') {
    return type.members.slice(0, MAX_CHILDREN).map((m) => memberNode(node, m));
  }
  if (type.kind === 'array') {
    const counts = type.counts;
    const count = counts[0] ?? 0;
    const stride = type.elem.size * counts.slice(1).reduce((a, b) => a * b, 1);
    const out: VarNode[] = [];
    for (let i = 0; i < Math.min(count, MAX_CHILDREN); i++) {
      const childType: TypeInfo =
        counts.length > 1
          ? { kind: 'array', name: type.name, size: stride, elem: type.elem, counts: counts.slice(1) }
          : type.elem;
      out.push({
        name: `[${i}]`,
        type: childType,
        addr: node.addr + i * stride,
        path: `${node.path}[${i}]`
      });
    }
    return out;
  }
  return [];
}

/** Cheap check used by tree views to decide whether to show an expand arrow. */
export function hasChildren(node: VarNode): boolean {
  if (node.addr === undefined) return false;
  const type = unwrapType(node.type);
  if (type.kind === 'struct' || type.kind === 'union') return type.members.length > 0;
  if (type.kind === 'array') return (type.counts[0] ?? 0) > 0 && type.elem.size > 0;
  return false;
}

function memberNode(parent: VarNode, m: MemberInfo): VarNode {
  return {
    name: m.name,
    type: m.type,
    addr: (parent.addr ?? 0) + m.offset,
    bitSize: m.bitSize,
    bitOffset: m.bitOffset,
    path: `${parent.path}.${m.name}`
  };
}

export function typeLabel(node: VarNode): string {
  return displayTypeName(node.type);
}

function hex(value: number, digits = 8): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(digits, '0')}`;
}

function decodeInteger(data: Buffer, signed: boolean): number {
  if (data.length >= 8) {
    const v = signed ? data.readBigInt64LE(0) : data.readBigUInt64LE(0);
    return Number(v);
  }
  if (signed) {
    if (data.length === 1) return data.readInt8(0);
    if (data.length === 2) return data.readInt16LE(0);
    if (data.length === 4) return data.readInt32LE(0);
    return data.readIntLE(0, data.length);
  }
  if (data.length === 1) return data.readUInt8(0);
  if (data.length === 2) return data.readUInt16LE(0);
  if (data.length === 4) return data.readUInt32LE(0);
  return data.readUIntLE(0, data.length);
}

function formatBase(type: TypeInfo, data: Buffer, bitSize?: number, bitOffset = 0): string {
  const t = unwrapType(type);
  if (t.kind !== 'base') return '';
  const encoding = t.encoding;
  if (bitSize !== undefined) {
    const raw = decodeInteger(data, false);
    const mask = bitSize >= 32 ? 0xffffffff : (1 << bitSize) - 1;
    const value = (raw >>> bitOffset) & mask;
    const signed = encoding === 0x05 || encoding === 0x06;
    const final = signed && bitSize < 32 && value & (1 << (bitSize - 1)) ? value - (1 << bitSize) : value;
    return String(final);
  }
  if (encoding === 0x04) {
    if (data.length === 4) return trimFloat(data.readFloatLE(0));
    if (data.length === 8) return trimFloat(data.readDoubleLE(0));
    return '<非法浮点长度>';
  }
  if (encoding === 0x02) return decodeInteger(data, false) !== 0 ? 'true' : 'false';
  if (encoding === 0x01) return hex(decodeInteger(data, false));
  if (encoding === 0x08 || encoding === 0x06) {
    if (data.length === 1) {
      const value = encoding === 0x06 ? data.readInt8(0) : data.readUInt8(0);
      // 可打印字符同时给出字符和码值；不可打印只显示数值，避免点号占位造成误解。
      if (value < 32 || value >= 127) return String(value);
      const ch = String.fromCharCode(value);
      return `'${ch === "'" || ch === '\\' ? `\\${ch}` : ch}' (${value})`;
    }
  }
  const signed = encoding === 0x05 || encoding === 0x06;
  return String(decodeInteger(data, signed));
}

function trimFloat(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const s = value.toPrecision(7);
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

function formatCharArray(node: VarNode, type: ArrayType, reader: ValueReader): Promise<string> | undefined {
  const t = unwrapType(type.elem);
  if (type.counts.length !== 1 || t.kind !== 'base' || t.size !== 1) return undefined;
  if (t.encoding !== 0x08 && t.encoding !== 0x06) return undefined;
  const count = Math.min(type.counts[0], 48);
  const addr = node.addr;
  if (addr === undefined) return undefined;
  return reader.read(addr, count).then((buf) => {
    let s = '';
    for (const b of buf) {
      if (b === 0) break;
      s += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
    }
    return s ? `"${s}"` : `{长度 ${buf.length}}`;
  });
}

export async function formatNodeValue(node: VarNode, reader: ValueReader): Promise<string> {
  if (node.addr === undefined) return '<无地址>';
  const type = unwrapType(node.type);
  try {
    if (type.kind === 'base') {
      const data = await reader.read(node.addr, type.size || 1);
      return formatBase(type, data, node.bitSize, node.bitOffset);
    }
    if (type.kind === 'enum') {
      const data = await reader.read(node.addr, type.size || 4);
      const raw = decodeInteger(data, false);
      const signed = decodeInteger(data, true);
      const name = type.values.get(String(signed)) ?? type.values.get(String(raw));
      return name ? `${name} (${signed})` : String(signed);
    }
    if (type.kind === 'pointer' || type.kind === 'reference') {
      const data = await reader.read(node.addr, type.size || 4);
      const value = decodeInteger(data, false);
      return value === 0 ? 'NULL' : hex(value);
    }
    if (type.kind === 'array') {
      if (type.elem.kind === 'base' && type.elem.size === 1) {
        const preview = formatCharArray(node, type, reader);
        if (preview) return preview;
      }
      const count = type.counts[0] ?? 0;
      return `{长度 ${count}}`;
    }
    if (type.kind === 'struct' || type.kind === 'union') {
      return type.kind === 'union' ? '{联合体}' : '{结构体}';
    }
    if (type.kind === 'void') return 'void';
    if (type.kind === 'function') return '<函数>';
    return '<类型未知>';
  } catch (err) {
    return `<${(err as Error).message}>`;
  }
}

export interface ResolvedExpression {
  node: VarNode;
  text: string;
}

export function resolveExpression(expression: string, symbols: DwarfSymbols): ResolvedExpression {
  const text = expression.trim();
  if (!text) throw new Error('表达式为空');
  const m = /^([A-Za-z_$][\w$]*)/.exec(text);
  if (!m) throw new Error('表达式必须以变量名开头');
  const rootName = m[1];
  const global = symbols.findGlobal(rootName);
  if (!global) throw new Error(`未找到变量 ${rootName}`);
  let node: VarNode = nodeFromGlobal(global);
  let index = m[0].length;
  while (index < text.length) {
    const rest = text.slice(index);
    const member = /^\.([A-Za-z_$][\w$]*)/.exec(rest);
    if (member) {
      const parent = unwrapType(node.type);
      if (parent.kind !== 'struct' && parent.kind !== 'union') {
        throw new Error(`${node.path} 不是结构体，无法访问成员 ${member[1]}`);
      }
      const found = parent.members.find((x) => x.name === member[1]);
      if (!found) throw new Error(`${node.path} 中不存在成员 ${member[1]}`);
      node = memberNode(node, found);
      index += member[0].length;
      continue;
    }
    const access = /^\[(\d+)\]/.exec(rest);
    if (access) {
      const arr = unwrapType(node.type);
      if (arr.kind !== 'array') throw new Error(`${node.path} 不是数组`);
      const i = Number(access[1]);
      const count = arr.counts[0] ?? 0;
      if (i >= count) throw new Error(`下标 ${i} 超出 ${node.path} 的范围（0..${count - 1}）`);
      const stride = arr.elem.size * arr.counts.slice(1).reduce((a, b) => a * b, 1);
      node = {
        name: `${node.name}[${i}]`,
        type:
          arr.counts.length > 1
            ? { kind: 'array', name: arr.name, size: stride, elem: arr.elem, counts: arr.counts.slice(1) }
            : arr.elem,
        addr: (node.addr ?? 0) + i * stride,
        path: `${node.path}[${i}]`
      };
      index += access[0].length;
      continue;
    }
    if (/^->/.test(rest)) {
      throw new Error('暂不支持 -> 指针解引用，请先监控指针变量本身');
    }
    throw new Error(`无法解析表达式片段 "${rest}"`);
  }
  if (node.addr === undefined) throw new Error(`${node.path} 没有固定 RAM 地址`);
  return { node, text };
}

export function splitAssignment(expression: string): { lhs: string; rhs: string } | undefined {
  let depth = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '=' && depth === 0) {
      const prev = expression[i - 1];
      const next = expression[i + 1];
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || next === '=') continue;
      return { lhs: expression.slice(0, i).trim(), rhs: expression.slice(i + 1).trim() };
    }
  }
  return undefined;
}

export async function writeNodeValue(node: VarNode, text: string, reader: ValueReader): Promise<string> {
  if (node.addr === undefined) throw new Error('变量没有固定 RAM 地址');
  const type = unwrapType(node.type);
  const raw = text.trim();
  let data: Buffer;
  if (type.kind === 'base' && type.encoding === 0x04) {
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new Error(`非法浮点数 ${raw}`);
    if (type.size === 4) {
      data = Buffer.alloc(4);
      data.writeFloatLE(num, 0);
    } else if (type.size === 8) {
      throw new Error('暂不支持写 8 字节 double');
    } else throw new Error('浮点类型长度不支持');
  } else {
    let value: number;
    if (raw === 'true') value = 1;
    else if (raw === 'false') value = 0;
    else if (type.kind === 'enum') {
      const byName = Array.from(type.values.entries()).find(([, name]) => name === raw);
      value = byName ? Number(byName[0]) : parseNumber(raw);
    } else value = parseNumber(raw);
    const size = type.size || 4;
    if (size !== 1 && size !== 2 && size !== 4) throw new Error(`暂不支持写 ${size} 字节类型`);
    data = Buffer.alloc(size);
    const signed = type.kind === 'base' && (type.encoding === 0x05 || type.encoding === 0x06);
    if (signed) {
      if (size === 1) data.writeInt8(value, 0);
      else if (size === 2) data.writeInt16LE(value, 0);
      else data.writeInt32LE(value, 0);
    } else {
      data.writeUIntLE(value >>> 0, 0, size);
    }
  }

  if (node.bitSize !== undefined) {
    const size = type.size || 4;
    const storage = await reader.read(node.addr, size, true);
    const current = decodeInteger(storage, false);
    const widthMask = node.bitSize >= 32 ? 0xffffffff : (1 << node.bitSize) - 1;
    const newBits = (decodeInteger(data, false) & widthMask) << (node.bitOffset ?? 0);
    const mask = (widthMask << (node.bitOffset ?? 0)) >>> 0;
    const next = ((current & ~mask) | newBits) >>> 0;
    data = Buffer.alloc(size);
    data.writeUInt32LE(next, 0);
  }

  await reader.writeNative(node.addr, data);
  return formatNodeValue(node, reader);
}

function parseNumber(text: string): number {
  const t = text.trim();
  if (/^[+-]?0x[0-9a-f]+$/i.test(t)) return Number.parseInt(t, 16);
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error(`非法数值 ${text}`);
  return Math.trunc(n);
}

export { isAggregate };
