import { describe, expect, it } from 'vitest';
import { definesFromKeilXml, splitDefines } from '../src/project/keil';

const XML = [
  '<Target>',
  '<TargetName>RAM</TargetName>',
  '<TargetOption><TargetArmAds><Cads><VariousControls>',
  '<Define></Define>',
  '</VariousControls></Cads></TargetArmAds></TargetOption>',
  '</Target>',
  '<Target>',
  '<TargetName>FLASH</TargetName>',
  '<TargetOption><TargetArmAds><Cads><VariousControls>',
  '<Define>CAN_MONITOR_NATIVE,UART_BRIDGE_RX_AUTODETECT=1,UART_BRIDGE_STORE_COPIES=2,UART_BRIDGE_STORE_SYSTEM_INFO=0</Define>',
  '</VariousControls></Cads></TargetArmAds></TargetOption>',
  '</Target>'
].join('\r\n');

describe('Keil project defines', () => {
  it('reads the FLASH target defines', () => {
    expect(definesFromKeilXml(XML, 'FLASH')).toEqual([
      'CAN_MONITOR_NATIVE',
      'UART_BRIDGE_RX_AUTODETECT=1',
      'UART_BRIDGE_STORE_COPIES=2',
      'UART_BRIDGE_STORE_SYSTEM_INFO=0'
    ]);
    expect(definesFromKeilXml(XML, 'RAM')).toEqual([]);
  });

  it('splits comma separated defines', () => {
    expect(splitDefines(' A ,B=1, ,C ')).toEqual(['A', 'B=1', 'C']);
    expect(splitDefines('')).toEqual([]);
  });
});
