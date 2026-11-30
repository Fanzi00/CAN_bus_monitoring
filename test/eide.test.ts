import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { patchEide } from '../src/project/eide';

const SAMPLE = [
  'version: "1.0"',
  'virtualFolder:',
  '  name: <virtual_root>',
  '  files: []',
  '  folders:',
  '    - name: Source Code',
  '      files: []',
  '      folders: []',
  'targets:',
  '  FLASH:',
  '    cppPreprocessAttrs:',
  '      defineList: []',
  '  RAM:',
  '    cppPreprocessAttrs:',
  '      defineList: []'
].join('\n');

describe('EIDE project patcher', () => {
  it('adds agent sources and defines once', () => {
    const original = SAMPLE;
    const first = patchEide(original, {
      target: 'FLASH',
      files: ['Src/can_monitor_agent.c', 'Src/UartBridge.c'],
      defines: [
        'CAN_MONITOR_NATIVE',
        'UART_BRIDGE_RX_AUTODETECT=1',
        'UART_BRIDGE_STORE_COPIES=2',
        'UART_BRIDGE_STORE_SYSTEM_INFO=0'
      ]
    });
    expect(first.changed).toBe(true);
    expect(first.text.match(/can_monitor_agent\.c/g)).toHaveLength(1);
    expect(first.text).toContain('- path: Src/UartBridge.c');
    expect(first.text).toContain('- CAN_MONITOR_NATIVE');
    expect(first.text).toContain('- UART_BRIDGE_STORE_SYSTEM_INFO=0');

    // Only the FLASH target gets defines.
    const flash = first.text.slice(first.text.indexOf('  FLASH:'), first.text.indexOf('  RAM:'));
    const ram = first.text.slice(first.text.indexOf('  RAM:'));
    expect(flash).toContain('CAN_MONITOR_NATIVE');
    expect(ram).not.toContain('CAN_MONITOR_NATIVE');

    const second = patchEide(first.text, {
      target: 'FLASH',
      files: ['Src/can_monitor_agent.c', 'Src/UartBridge.c'],
      defines: ['CAN_MONITOR_NATIVE']
    });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);

    const parsed = parse(first.text) as any;
    const folders = parsed.virtualFolder.folders as Array<{ name: string; files: Array<{ path: string }> }>;
    const source = folders.find((f) => f.name === 'Source Code');
    expect(source?.files.some((f) => f.path === 'Src/can_monitor_agent.c')).toBe(true);
    expect(parsed.targets.FLASH.cppPreprocessAttrs.defineList).toContain('CAN_MONITOR_NATIVE');
    expect(parsed.targets.RAM.cppPreprocessAttrs.defineList ?? []).not.toContain('CAN_MONITOR_NATIVE');
  });

  it('creates the Source Code folder if missing', () => {
    const text = [
      'version: "1.0"',
      'virtualFolder:',
      '  name: <virtual_root>',
      '  files: []',
      '  folders:',
      '    - name: Other',
      '      files: []',
      '      folders: []',
      'targets:',
      '  FLASH:',
      '    cppPreprocessAttrs:',
      '      defineList: []'
    ].join('\n');
    const out = patchEide(text, {
      target: 'FLASH',
      files: ['Src/can_monitor_agent.c'],
      defines: ['CAN_MONITOR_NATIVE']
    });
    expect(out.text).toContain('- name: Source Code');
    expect(out.text).toContain('        - path: Src/can_monitor_agent.c');
    expect(out.text).toContain('      defineList:\n        - CAN_MONITOR_NATIVE');
    const parsed = parse(out.text) as any;
    expect(parsed.virtualFolder.folders.some((f: any) => f.name === 'Source Code')).toBe(true);
    expect(parsed.targets.FLASH.cppPreprocessAttrs.defineList).toContain('CAN_MONITOR_NATIVE');
  });
});
