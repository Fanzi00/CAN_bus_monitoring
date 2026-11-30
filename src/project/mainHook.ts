export interface HookResult {
  text: string;
  changed: boolean;
  note?: string;
}

/** Add the extern declaration and main-loop hook used by the monitor agent. */
export function ensureCanMonitorHook(text: string): HookResult {
  if (/CanMonitor_Process\s*\(\s*\)/.test(text)) {
    return { text, changed: false };
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indentUnit = text.includes('\t') ? '\t' : '    ';
  let out = text;
  let changed = false;

  if (!/extern\s+void\s+CanMonitor_Process/.test(out)) {
    const bom = out.startsWith('\ufeff') ? '\ufeff' : '';
    const body = bom ? out.slice(1) : out;
    out = `${bom}extern void CanMonitor_Process(void);${eol}${body}`;
    changed = true;
  }

  const mainMatch = /\b(?:int|void)\s+main\s*\([^;{}]*\)\s*\{/.exec(out);
  if (!mainMatch) {
    return { text: out, changed, note: '未找到 main() 函数，请手动在 while(1) 中调用 CanMonitor_Process()' };
  }
  const bodyStart = mainMatch.index + mainMatch[0].length;
  const mainEnd = findMatchingBrace(out, bodyStart - 1);
  if (mainEnd < 0) {
    return { text: out, changed, note: 'main() 括号不匹配，请手动添加 CanMonitor_Process()' };
  }

  let insertAt = -1;
  const loopRe = /while\s*\(\s*1\s*\)\s*\{|for\s*\(\s*;\s*;\s*\)\s*\{/g;
  loopRe.lastIndex = bodyStart;
  let m: RegExpExecArray | null;
  while ((m = loopRe.exec(out))) {
    if (m.index >= mainEnd) break;
    const loopBodyStart = m.index + m[0].length;
    const loopEnd = findMatchingBrace(out, loopBodyStart - 1);
    if (loopEnd < 0) break;
    if (loopEnd <= mainEnd) {
      insertAt = loopEnd;
      break;
    }
  }
  if (insertAt < 0) insertAt = mainEnd;

  const lineStart = out.lastIndexOf('\n', insertAt - 1) + 1;
  const closingIndent = out.slice(lineStart, insertAt).match(/^[ \t]*/)?.[0] ?? '';
  const bodyIndent = `${closingIndent}${indentUnit}`;
  const hook = [
    `${bodyIndent}/* CAN_MONITOR_HOOK */`,
    `${bodyIndent}#ifdef CAN_MONITOR_NATIVE`,
    `${bodyIndent}${indentUnit}CanMonitor_Process();`,
    `${bodyIndent}#endif`,
    ''
  ].join(eol);
  out = out.slice(0, lineStart) + hook + out.slice(lineStart);
  changed = true;
  return { text: out, changed };
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  let state: 'code' | 'line' | 'block' | 'string' | 'char' = 'code';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (ch === '"') {
        state = 'string';
        i++;
        continue;
      }
      if (ch === "'") {
        state = 'char';
        i++;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return i;
      }
    } else if (state === 'line') {
      if (ch === '\n') state = 'code';
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
        continue;
      }
    } else if (state === 'string' || state === 'char') {
      if (ch === '\\') i++;
      else if ((state === 'string' && ch === '"') || (state === 'char' && ch === "'")) state = 'code';
    }
    i++;
  }
  return -1;
}
