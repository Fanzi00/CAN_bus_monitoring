import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { parse } from 'yaml';
import { patchEideRomStart } from '../src/project/eideMemory';

const EIDE = 'D:\\Desktop\\test\\qi_spj\\.eide\\eide.yml';

describe('EIDE rom base patcher', () => {
  it('moves the FLASH target to 0x2000 once', () => {
    const original = fs.readFileSync(EIDE, 'utf8');
    const first = patchEideRomStart(original, 'FLASH', '0x2000');
    expect(first.changed).toBe(true);

    const parsed = parse(first.text) as any;
    const flash = parsed.targets.FLASH;
    expect(flash.toolchainConfigMap.AC5.options.linker['ro-base']).toBe('0x2000');
    const rom = flash.toolchainConfigMap.AC5.storageLayout.ROM as Array<{
      isStartup: boolean;
      mem: { startAddr: string; size: string };
    }>;
    expect(rom.find((r) => r.isStartup)?.mem.startAddr).toBe('0x2000');
    expect(rom.find((r) => r.isStartup)?.mem.size).toBe('0x40000');

    const ram = parsed.targets.RAM;
    expect(ram.toolchainConfigMap.AC5.options.linker['ro-base']).toBe('0x00000000');

    const second = patchEideRomStart(first.text, 'FLASH', '0x2000');
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });
});
