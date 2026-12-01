import * as fs from 'fs';

export interface PatchOutcome {
  text: string;
  changed: boolean;
  notes: string[];
}

interface Rule {
  from: RegExp;
  /** 使用 \n 书写换行，写入时会自动换成文件本身的换行风格；支持 $1 之类的分组引用。 */
  to: string;
  note: string;
}

/**
 * 源文件是 GBK 编码，必须按 latin1 读写才能保证非 ASCII 字节不被改写。
 * latin1 与字节一一对应，ASCII 片段可照常做文本匹配。
 */
export function readSource(file: string): string {
  return fs.readFileSync(file, 'latin1');
}

export function writeSource(file: string, text: string): void {
  fs.writeFileSync(file, text, 'latin1');
}

function applyRules(text: string, rules: Rule[]): PatchOutcome {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = text;
  const notes: string[] = [];
  for (const rule of rules) {
    const to = rule.to.split(/\r?\n/).join(eol);
    const probe = new RegExp(rule.from.source, rule.from.flags);
    if (!probe.test(out)) continue;
    const next = out.replace(new RegExp(rule.from.source, rule.from.flags), to);
    if (next !== out) {
      out = next;
      notes.push(rule.note);
    }
  }
  return { text: out, changed: out !== text, notes };
}

/** can.c：去掉发送忙等、收紧错误判定、修 bus-off 重初始化。 */
export function patchCanC(text: string): PatchOutcome {
  const rules: Rule[] = [
    {
      from: /^[ \t]*uint32_t sendDly = 50000;[ \t]*\r?\n/gm,
      to: '',
      note: 'can.c: 删除发送忙等变量 sendDly'
    },
    {
      from: /^[ \t]*while \(\( \(CAN1 -> GSR & \(1 << 5\)\) \) && \(sendDly--\)\);[ \t]*\r?\n[ \t]*if\(sendDly == 0\)[ \t]*\r?\n[ \t]*return \(FALSE\);[ \t]*\r?\n/gm,
      to: '',
      note: 'can.c: 删除 CAN1 发送忙等，避免阻塞主循环'
    },
    {
      from: /^[ \t]*while \(\( \(CAN2 -> GSR & \(1 << 5\)\) \) && \(sendDly--\)\);[ \t]*\r?\n/gm,
      to: '',
      note: 'can.c: 删除 CAN2 发送忙等'
    },
    {
      from: /if \(\( gCanSta0 & \(0xc0\) \) \|\| \(CAN1ErrCount>0\)\|\|\(gCanSta1 & 0X0000F4\)\)/,
      to: 'if ((gCanSta0 & (1UL << 7)) != 0U)',
      note: 'can.c: CAN1 错误判定只看 bus-off 位'
    },
    {
      from: /if \(\( gCanSta0_2 & \(0xc0\) \) \|\| \(CAN2ErrCount>0\)\|\|\(gCanSta1_2 & 0X0000F4\)\)/,
      to: 'if ((gCanSta0_2 & (1UL << 7)) != 0U)',
      note: 'can.c: CAN2 错误判定只看 bus-off 位'
    },
    {
      from: /^([ \t]*)if \(\( CAN1 -> GSR & \(0xc0\) \) \|\| \(CAN1->ICR & 0X0000Fd\)\)\r?\n((?:[^\r\n]*\r?\n){3})/m,
      to: '$1gCanSta1 = CAN1->ICR;\n$1if ((CAN1 -> GSR & (1UL << 7)) != 0U)\n$2',
      note: 'can.c: 记录 CAN1 ICR 并按 bus-off 重初始化'
    },
    {
      from: /^([ \t]*)if \(\( CAN2 -> GSR & \(0xc0\) \) \|\| \(CAN2->ICR & 0X0000Fd\)\)\r?\n((?:[^\r\n]*\r?\n){3})/m,
      to: '$1gCanSta1_2 = CAN2->ICR;\n$1if ((CAN2 -> GSR & (1UL << 7)) != 0U)\n$2',
      note: 'can.c: 记录 CAN2 ICR 并按 bus-off 重初始化'
    },
    {
      from: /^([ \t]*)CAN2_Init\(gSysInfo\[0\]\.vBps\);[ \t]*$/m,
      to: '$1CAN2_Init(gSysInfo[0].vBps2);',
      note: 'can.c: CAN2 bus-off 重初始化改用 vBps2'
    }
  ];
  return applyRules(text, rules);
}

/** CanOpen.c：发送队列只在真正发出后才占用，并修正长度保护。 */
export function patchCanOpenC(text: string): PatchOutcome {
  const rules: Rule[] = [];
  if (!/<limits\.h>/.test(text)) {
    rules.push({
      from: /^([ \t]*)#include "canopen\.h"[ \t]*\r?\n/m,
      to: '$1#include <limits.h>\n$1#include "canopen.h"\n',
      note: 'CanOpen.c: 引入 <limits.h> 供长度保护使用'
    });
  }
  if (!/CHAR_MIN\s*<\s*0/.test(text)) {
    rules.push(
      {
        from: /^([ \t]*)if\(vLen > 8\)\r?\n[ \t]*vLen = 8;[ \t]*$/m,
        to: '$1#if CHAR_MIN < 0\n$1if(vLen < 0)\n$1\tvLen = 0;\n$1#endif\n$1if(vLen > 8)\n$1vLen = 8;',
        note: 'CanOpen.c: CAN_SendXLen 增加长度下界保护'
      },
      {
        from: /^([ \t]*)vLen = vLen & 7;[ \t]*$/m,
        to: '$1#if CHAR_MIN < 0\n$1if(vLen < 0)\n$1\tvLen = 0;\n$1#endif\n$1if(vLen > 8)\n$1vLen = 8;',
        note: 'CanOpen.c: CAN2_SendXLen 修正 8 字节被 &7 截断的问题'
      }
    );
  }
  rules.push(
    {
      from: /^([ \t]*)MsgBuf_TX1\[stCh\]\.vEmpty = 0;\r?\n[ \t]*if \( CAN1_SendMessage\( &MsgBuf_TX1\[stCh\] \) == FALSE \)\r?\n[ \t]*\{\r?\n[ \t]*\}/m,
      to: '$1if ( CAN1_SendMessage( &MsgBuf_TX1[stCh] ) != FALSE )\n$1{\n$1\tMsgBuf_TX1[stCh].vEmpty = 0;\n$1}',
      note: 'CanOpen.c: CAN1 发送成功后才清空队列槽'
    },
    {
      from: /^([ \t]*)MsgBuf_TX2\[stCh2\]\.vEmpty = 0;\r?\n[ \t]*if \( CAN2_SendMessage\( &MsgBuf_TX2\[stCh2\] \) == FALSE \)\r?\n[ \t]*\{\r?\n[ \t]*\}/m,
      to: '$1if ( CAN2_SendMessage( &MsgBuf_TX2[stCh2] ) != FALSE )\n$1{\n$1\tMsgBuf_TX2[stCh2].vEmpty = 0;\n$1}',
      note: 'CanOpen.c: CAN2 发送成功后才清空队列槽'
    }
  );
  return applyRules(text, rules);
}
