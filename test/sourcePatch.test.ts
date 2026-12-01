import { describe, expect, it } from 'vitest';
import { patchCanC, patchCanOpenC } from '../src/project/sourcePatch';

const EOL = '\r\n';

function lines(...items: string[]): string {
  return items.join(EOL) + EOL;
}

describe('can.c patch', () => {
  const original = lines(
    'uint32_t CAN1_SendMessage( CAN_MSG *pTxBuf )',
    '{',
    '  uint32_t CANStatus;',
    '  uint32_t sendDly = 50000;',
    '',
    '//  if(Can_Err_Chk())',
    '//\t  return FALSE;',
    '  ',
    '  while (( (CAN1 -> GSR & (1 << 5)) ) && (sendDly--));',
    '  if(sendDly == 0)',
    '\t\treturn (FALSE);',
    '\t',
    '  CANStatus = CAN1 -> SR;',
    '}',
    '',
    'unsigned char Can_Err_Chk(void)',
    '{',
    '\tif (( gCanSta0 & (0xc0) ) || (CAN1ErrCount>0)||(gCanSta1 & 0X0000F4))',
    '\t{',
    '\t\treturn 1;',
    '\t}',
    '}',
    '',
    'void CAN_IRQHandler(void)',
    '{',
    '\tif (( CAN2 -> GSR & (0xc0) ) || (CAN2->ICR & 0X0000Fd))',
    '\t{',
    '  \t//\tdelay_ms(10);',
    '\t\tCAN2_Init(gSysInfo[0].vBps);',
    '\t}',
    '}'
  );

  it('removes the busy wait and tightens the error checks', () => {
    const result = patchCanC(original);
    expect(result.changed).toBe(true);
    expect(result.text).not.toContain('sendDly');
    expect(result.text).toContain('if ((gCanSta0 & (1UL << 7)) != 0U)');
    expect(result.text).toContain('\tgCanSta1_2 = CAN2->ICR;');
    expect(result.text).toContain('if ((CAN2 -> GSR & (1UL << 7)) != 0U)');
    expect(result.text).toContain('CAN2_Init(gSysInfo[0].vBps2);');
    expect(result.text).not.toContain('0xc0');
  });

  it('is idempotent', () => {
    const once = patchCanC(original);
    const twice = patchCanC(once.text);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });
});

describe('CanOpen.c patch', () => {
  const original = lines(
    '#include "canopen.h"',
    '#include "app_usr.h"',
    '',
    'void CAN_SendXLen(unsigned long vID, unsigned char* vpData, char vLen)',
    '{',
    '\tif(vLen > 8)',
    '\tvLen = 8;',
    '}',
    '',
    'void CAN2_SendXLen(unsigned long vID, unsigned char* vpData, char vLen)',
    '{',
    '\tvLen = vLen & 7;',
    '}',
    '',
    'void Can_Send_Prog(void)',
    '{',
    '\t\tif(MsgBuf_TX1[stCh].vEmpty)',
    '\t\t{',
    '\t\t\tMsgBuf_TX1[stCh].vEmpty = 0;',
    '\t\t\tif ( CAN1_SendMessage( &MsgBuf_TX1[stCh] ) == FALSE )',
    '\t\t\t{',
    '\t\t\t}',
    '\t\t\t\tbreak;',
    '\t\t}',
    '}'
  );

  it('clears the TX slot only after a successful send', () => {
    const result = patchCanOpenC(original);
    expect(result.changed).toBe(true);
    expect(result.text).toContain('#include <limits.h>');
    expect(result.text).toContain('if ( CAN1_SendMessage( &MsgBuf_TX1[stCh] ) != FALSE )');
    const sendIndex = result.text.indexOf('CAN1_SendMessage( &MsgBuf_TX1[stCh] ) != FALSE');
    const clearIndex = result.text.indexOf('MsgBuf_TX1[stCh].vEmpty = 0;');
    expect(clearIndex).toBeGreaterThan(sendIndex);
  });

  it('does not truncate an 8-byte frame to zero length', () => {
    const result = patchCanOpenC(original);
    expect(result.text).not.toContain('vLen = vLen & 7;');
    expect(result.text).toContain('if(vLen > 8)');
  });

  it('is idempotent', () => {
    const once = patchCanOpenC(original);
    const twice = patchCanOpenC(once.text);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });
});
