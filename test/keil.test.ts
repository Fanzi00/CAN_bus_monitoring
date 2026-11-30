import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { definesFromKeilXml, readKeilDefines, splitDefines } from '../src/project/keil';

const KEIL_ROOT = 'D:\\Desktop\\test\\qi_spj';
const UVPROJX = `${KEIL_ROOT}\\MC_LCD - 7Control_V1.1.uvprojx`;

describe('Keil project defines', () => {
  it('reads the FLASH target defines from the real uvprojx', () => {
    const xml = fs.readFileSync(UVPROJX, 'utf8');
    expect(definesFromKeilXml(xml, 'FLASH')).toEqual([
      'CAN_MONITOR_NATIVE',
      'UART_BRIDGE_RX_AUTODETECT=1',
      'UART_BRIDGE_STORE_COPIES=2',
      'UART_BRIDGE_STORE_SYSTEM_INFO=0'
    ]);
    expect(definesFromKeilXml(xml, 'RAM')).toEqual([]);
    expect(readKeilDefines(KEIL_ROOT, 'FLASH')).toHaveLength(4);
  });

  it('splits comma separated defines', () => {
    expect(splitDefines(' A ,B=1, ,C ')).toEqual(['A', 'B=1', 'C']);
    expect(splitDefines('')).toEqual([]);
  });
});
