import { describe, expect, it } from 'vitest';
import { patchKeilProjectXml } from '../src/project/keilProject';

function uvprojx(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="no" ?>',
    '<Project>',
    '  <Targets>',
    '    <Target>',
    '      <TargetName>RAM</TargetName>',
    '      <TargetOption>',
    '        <TargetArmAds>',
    '          <Cads>',
    '            <VariousControls>',
    '              <Define></Define>',
    '            </VariousControls>',
    '          </Cads>',
    '        </TargetArmAds>',
    '      </TargetOption>',
    '      <Groups>',
    '        <Group>',
    '          <GroupName>Source Code</GroupName>',
    '          <Files>',
    '            <File>',
    '              <FileName>main.c</FileName>',
    '              <FileType>1</FileType>',
    '              <FilePath>.\\Src\\main.c</FilePath>',
    '            </File>',
    '          </Files>',
    '        </Group>',
    '      </Groups>',
    '    </Target>',
    '    <Target>',
    '      <TargetName>FLASH</TargetName>',
    '      <TargetOption>',
    '        <TargetArmAds>',
    '          <Cads>',
    '            <VariousControls>',
    '              <Define></Define>',
    '            </VariousControls>',
    '          </Cads>',
    '        </TargetArmAds>',
    '      </TargetOption>',
    '      <Groups>',
    '        <Group>',
    '          <GroupName>Source Code</GroupName>',
    '          <Files>',
    '            <File>',
    '              <FileName>main.c</FileName>',
    '              <FileType>1</FileType>',
    '              <FilePath>.\\Src\\main.c</FilePath>',
    '            </File>',
    '          </Files>',
    '        </Group>',
    '      </Groups>',
    '    </Target>',
    '  </Targets>',
    '</Project>',
    ''
  ].join('\r\n');
}

const FILES = [{ name: 'can_monitor_agent.c', path: 'Src/can_monitor_agent.c' }];

describe('uvprojx patch', () => {
  it('adds the agent source and defines to the FLASH target only', () => {
    const result = patchKeilProjectXml(uvprojx(), {
      target: 'FLASH',
      files: FILES,
      defines: ['CAN_MONITOR_NATIVE', 'CAN_MONITOR_CAN1_SEND_STYLE=1']
    });
    expect(result.changed).toBe(true);
    const targets = result.text.split('<TargetName>');
    const flash = targets.find((block) => block.startsWith('FLASH')) ?? '';
    expect(flash).toContain('<FileName>can_monitor_agent.c</FileName>');
    expect(flash).toContain('<FilePath>.\\Src\\can_monitor_agent.c</FilePath>');
    expect(flash).toContain('<Define>CAN_MONITOR_NATIVE,CAN_MONITOR_CAN1_SEND_STYLE=1</Define>');
    const ram = targets.find((block) => block.startsWith('RAM')) ?? '';
    expect(ram).not.toContain('can_monitor_agent.c');
    expect(ram).toContain('<Define></Define>');
  });

  it('keeps existing defines and files intact', () => {
    const first = patchKeilProjectXml(uvprojx(), {
      target: 'FLASH',
      files: FILES,
      defines: ['CAN_MONITOR_NATIVE']
    });
    const second = patchKeilProjectXml(first.text, {
      target: 'FLASH',
      files: FILES,
      defines: ['CAN_MONITOR_NATIVE', 'UART_BRIDGE_RX_AUTODETECT=1']
    });
    expect(second.changed).toBe(true);
    expect(second.text).toContain('<Define>CAN_MONITOR_NATIVE,UART_BRIDGE_RX_AUTODETECT=1</Define>');
    expect(second.text.match(/<FileName>can_monitor_agent\.c<\/FileName>/g)).toHaveLength(1);
  });

  it('is idempotent', () => {
    const once = patchKeilProjectXml(uvprojx(), {
      target: 'FLASH',
      files: FILES,
      defines: ['CAN_MONITOR_NATIVE']
    });
    const twice = patchKeilProjectXml(once.text, {
      target: 'FLASH',
      files: FILES,
      defines: ['CAN_MONITOR_NATIVE']
    });
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });
});
