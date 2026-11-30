import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DwarfSymbols } from '../src/dwarf/types';
import { MonitorSession } from '../src/monitor/session';

const AXF = process.env.QI_AXF || 'D:\\Desktop\\test\\qi_spj\\FLASH\\MC_LCD - 7Control_V.axf';

function fakeSymbols(): DwarfSymbols {
  return DwarfSymbols.load(fs.readFileSync(AXF));
}

describe('MonitorSession with the mock agent', () => {
  it('connects, reads 1/2/4 bytes and writes back', async () => {
    const memFile = path.join(os.tmpdir(), `can-monitor-mock-${Date.now()}.json`);
    fs.writeFileSync(
      memFile,
      JSON.stringify({
        '0x10000000': [0x11, 0x22, 0x33, 0x44],
        '0x2007edcc': [0x34, 0x12]
      })
    );
    const session = await MonitorSession.connect(fakeSymbols(), {
      adapter: 'mock',
      mockMemoryFile: memFile,
      timeoutMs: 500,
      pollIntervalMs: 50
    });
    try {
      expect(session.info?.protocol).toBe(3);
      expect(Array.from(await session.read(0x10000000, 4))).toEqual([0x11, 0x22, 0x33, 0x44]);
      const two = await session.read(0x2007edcc, 2);
      expect(two.readUInt16LE(0)).toBe(0x1234);

      await session.writeNative(0x10000000, Buffer.from([0xaa, 0xbb]));
      const after = await session.read(0x10000000, 2, true);
      expect(after.readUInt16LE(0)).toBe(0xbbaa);

      await session.writeNative(0x10000000, Buffer.from([0x78, 0x56, 0x34, 0x12]));
      const four = await session.read(0x10000000, 4, true);
      expect(four.readUInt32LE(0)).toBe(0x12345678);
    } finally {
      await session.close();
      fs.unlinkSync(memFile);
    }
  });
});
