import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { ensureCanMonitorHook } from '../src/project/mainHook';

describe('main loop hook', () => {
  it('leaves already-adapted main.c untouched', () => {
    const text = fs.readFileSync('D:\\Desktop\\test\\qi_spj\\Src\\main.c', 'utf8');
    const result = ensureCanMonitorHook(text);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(text);
  });

  it('inserts extern and hook inside while(1)', () => {
    const text = [
      '#include <stdio.h>',
      'int main(void)',
      '{',
      '    init();',
      '    while (1)',
      '    {',
      '        task();',
      '    }',
      '}'
    ].join('\r\n');
    const result = ensureCanMonitorHook(text);
    expect(result.changed).toBe(true);
    expect(result.text).toContain('extern void CanMonitor_Process(void);');
    expect(result.text).toContain('#ifdef CAN_MONITOR_NATIVE');
    expect(result.text).toContain('CanMonitor_Process();');
    const whileIndex = result.text.indexOf('while (1)');
    const callIndex = result.text.indexOf('CanMonitor_Process();', whileIndex);
    const closeIndex = result.text.indexOf('    }', callIndex);
    expect(callIndex).toBeGreaterThan(whileIndex);
    expect(closeIndex).toBeGreaterThan(callIndex);

    const again = ensureCanMonitorHook(result.text);
    expect(again.changed).toBe(false);
  });
});
