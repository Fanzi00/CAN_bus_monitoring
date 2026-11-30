export interface RomPatchResult {
  text: string;
  changed: boolean;
  notes: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function normalizeHex(value: string): string {
  const n = Number.parseInt(value, 16);
  return Number.isFinite(n) ? `0x${n.toString(16)}` : value.toLowerCase();
}

/**
 * Idempotently move an EIDE target's startup ROM region and ro-base.
 * Keil 的 CAN 下载要求应用位于 0x2000，与 Boot 保持一致。
 */
export function patchEideRomStart(text: string, target: string, startAddr: string): RomPatchResult {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const notes: string[] = [];
  let changed = false;

  const targetsIdx = lines.findIndex((line) => /^\s*targets:\s*$/.test(line));
  if (targetsIdx < 0) {
    return { text, changed, notes: ['未找到 targets 字段，未调整链接地址'] };
  }

  const targetRe = new RegExp(`^(\\s*)${escapeRegExp(target)}:\\s*$`);
  let targetIdx = -1;
  let targetIndent = 0;
  for (let i = targetsIdx + 1; i < lines.length; i++) {
    const m = targetRe.exec(lines[i]);
    if (m) {
      targetIdx = i;
      targetIndent = m[1].length;
      break;
    }
    if (lines[i].trim() && indentOf(lines[i]) <= indentOf(lines[targetsIdx])) break;
  }
  if (targetIdx < 0) {
    return { text, changed, notes: [`未找到目标 ${target}，未调整链接地址`] };
  }

  let end = lines.length;
  for (let i = targetIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && indentOf(lines[i]) <= targetIndent) {
      end = i;
      break;
    }
  }

  for (let i = targetIdx + 1; i < end; i++) {
    const m = /^(\s*)ro-base:\s*"?([^"\s]+)"?\s*$/.exec(lines[i]);
    if (!m) continue;
    if (normalizeHex(m[2]) !== normalizeHex(startAddr)) {
      lines[i] = `${m[1]}ro-base: "${startAddr}"`;
      changed = true;
      notes.push(`已把 ${target} 的 ro-base 调整为 ${startAddr}`);
    }
  }

  for (let i = targetIdx + 1; i < end; i++) {
    if (!/^\s*isStartup:\s*true\s*$/.test(lines[i])) continue;

    let itemStart = i;
    while (itemStart > targetIdx && !/^\s*-\s*id:/.test(lines[itemStart])) itemStart--;
    if (itemStart <= targetIdx) break;

    const itemIndent = indentOf(lines[itemStart]);
    let itemEnd = end;
    for (let j = itemStart + 1; j < end; j++) {
      if (lines[j].trim() && indentOf(lines[j]) === itemIndent && /^\s*-\s*/.test(lines[j])) {
        itemEnd = j;
        break;
      }
    }

    for (let j = itemStart; j < itemEnd; j++) {
      const m = /^(\s*)startAddr:\s*"?([^"\s]+)"?\s*$/.exec(lines[j]);
      if (!m || normalizeHex(m[2]) === normalizeHex(startAddr)) continue;
      lines[j] = `${m[1]}startAddr: "${startAddr}"`;
      changed = true;
      notes.push(`已把 ${target} 的启动 ROM 起始地址调整为 ${startAddr}`);
    }
    break;
  }

  return { text: changed ? lines.join(eol) : text, changed, notes };
}
