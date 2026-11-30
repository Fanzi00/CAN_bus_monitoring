import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DwarfSymbols } from '../src/dwarf/types';
import { MonitorSession } from '../src/monitor/session';

const AXF = 'd:/Desktop/test/qi_spj/FLASH/MC_LCD - 7Control_V.axf';

describe('snapshot table polling', () => {
  it('configures the table and primes the read cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canmon-'));
    const memFile = join(dir, 'mem.json');
    writeFileSync(memFile, JSON.stringify({ '0x10000100': [0x34, 0x12], '0x10000102': [0xcd, 0xab] }));

    const logs: string[] = [];
    const symbols = DwarfSymbols.load(readFileSync(AXF));
    const session = new MonitorSession(symbols, {
      adapter: 'mock',
      mockMemoryFile: memFile,
      pollIntervalMs: 50,
      timeoutMs: 500,
      cacheTtlMs: 2000,
      log: (message) => logs.push(message)
    });
    await session.open();
    try {
      session.syncSnapshotEntries([
        { addr: 0x10000100, len: 2 },
        { addr: 0x10000102, len: 2 }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(logs.some((line) => line.includes('快照表已启用'))).toBe(true);
      const first = await session.read(0x10000100, 2);
      const second = await session.read(0x10000102, 2);
      expect(first.readUInt16LE(0)).toBe(0x1234);
      expect(second.readUInt16LE(0)).toBe(0xabcd);
    } finally {
      await session.close();
    }
  });
});
