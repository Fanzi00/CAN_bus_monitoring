import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { DwarfSymbols } from '../src/dwarf/types';
import { childrenOf, nodeFromGlobal, resolveExpression, formatNodeValue, unwrapType } from '../src/symbols/value';

const AXF = process.env.QI_AXF || 'D:\\Desktop\\test\\qi_spj\\FLASH\\MC_LCD - 7Control_V.axf';

describe('DWARF symbols from a real Keil AXF', () => {
  it('parses globals and type information', () => {
    expect(fs.existsSync(AXF), `missing AXF: ${AXF}`).toBe(true);
    const symbols = DwarfSymbols.load(fs.readFileSync(AXF));
    expect(symbols.globals.length).toBeGreaterThan(50);

    const sysInfo = symbols.findGlobal('gSysInfo');
    expect(sysInfo, 'gSysInfo should be present').toBeTruthy();
    expect(sysInfo!.type.kind).toBe('array');
    expect(sysInfo!.addr).toBeGreaterThan(0x10000000);
    expect(sysInfo!.addr).toBeLessThan(0x20080000);

    const node = nodeFromGlobal(sysInfo!);
    const elements = childrenOf(node);
    expect(elements.length).toBeGreaterThan(0);
    const first = elements[0];
    const elementType = unwrapType(first.type);
    expect(elementType.kind === 'struct' || elementType.kind === 'union').toBe(true);
    const members = childrenOf(first);
    expect(members.length).toBeGreaterThan(0);
    expect(members.some((m) => m.name === 'vBps')).toBe(true);

    const resolved = resolveExpression('gSysInfo[0].vBps', symbols);
    expect(resolved.node.name).toBe('vBps');
    expect(resolved.node.addr).toBeGreaterThan(0);

    console.log(`globals=${symbols.globals.length} duplicates=${symbols.duplicates.length}`);
    console.log(`gSysInfo @0x${sysInfo!.addr.toString(16)} members=${members.length}`);
    console.log(`members: ${members.slice(0, 12).map((m) => m.name).join(', ')}`);
    console.log(`gSysInfo[0].vBps @0x${resolved.node.addr?.toString(16)} type=${resolved.node.type.kind}`);
  });

  it('formats values through a fake reader', async () => {
    const symbols = DwarfSymbols.load(fs.readFileSync(AXF));
    const g = symbols.findGlobal('gSysInfo');
    expect(g).toBeTruthy();
    const reader = {
      async read(addr: number, len: number): Promise<Buffer> {
        const buf = Buffer.alloc(len);
        for (let i = 0; i < len; i++) buf[i] = (addr + i) & 0xff;
        return buf;
      },
      async writeNative(): Promise<void> {
        // no-op
      }
    };
    const text = await formatNodeValue(nodeFromGlobal(g!), reader);
    expect(typeof text).toBe('string');
    expect(text.length).toBeGreaterThan(0);
  });
});
