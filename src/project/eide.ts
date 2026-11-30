export interface EidePatchOptions {
  target?: string;
  folder?: string;
  files: string[];
  defines: string[];
}

export interface EidePatchResult {
  text: string;
  changed: boolean;
  notes: string[];
}

const DEFAULT_TARGET = 'FLASH';
const DEFAULT_FOLDER = 'Source Code';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

/** Idempotently add source files and preprocessor defines to an EIDE eide.yml. */
export function patchEide(text: string, options: EidePatchOptions): EidePatchResult {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r?\n/);
  const notes: string[] = [];
  let changed = false;

  const files = options.files.map((f) => f.replace(/\\/g, '/'));
  const folder = options.folder ?? DEFAULT_FOLDER;
  const target = options.target ?? DEFAULT_TARGET;

  // ---- files ----
  const folderRe = new RegExp(`^(\\s*)-\\s*name:\\s*${escapeRegExp(folder)}\\s*$`);
  let folderIdx = lines.findIndex((line) => folderRe.test(line));
  if (folderIdx < 0) {
    const vfIdx = lines.findIndex((line) => /^\s*virtualFolder:\s*$/.test(line));
    const foldersIdx = vfIdx >= 0 ? lines.findIndex((line, i) => i > vfIdx && /^\s*folders:\s*$/.test(line)) : -1;
    if (foldersIdx < 0) {
      notes.push('未找到 virtualFolder，无法自动加入源文件');
    } else {
      const folderIndent = indentOf(lines[foldersIdx]) + 2;
      const pad = ' '.repeat(folderIndent);
      const filePad = ' '.repeat(folderIndent + 2);
      const block = [
        `${pad}- name: ${folder}`,
        `${filePad}files:`,
        ...files.map((f) => `${filePad}  - path: ${f}`),
        `${filePad}folders: []`
      ];
      lines.splice(foldersIdx + 1, 0, ...block);
      changed = true;
      notes.push(`已创建源码分组 ${folder}`);
      folderIdx = foldersIdx + 1;
    }
  }

  if (folderIdx >= 0) {
    const folderIndent = indentOf(lines[folderIdx]);
    let filesIdx = -1;
    let foldersIdx = -1;
    for (let i = folderIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const ind = indentOf(line);
      if (ind <= folderIndent) break;
      if (filesIdx < 0 && /^\s*files:/.test(line)) filesIdx = i;
      else if (ind === folderIndent + 2 && /^\s*\/?folders:\s*(\[\])?\s*$/.test(line)) {
        foldersIdx = i;
        break;
      }
    }
    if (filesIdx < 0) {
      notes.push(`源码分组 ${folder} 缺少 files 字段`);
    } else {
      const filesIndent = indentOf(lines[filesIdx]);
      const entryIndent = filesIndent + 2;
      const end = foldersIdx > filesIdx ? foldersIdx : lines.length;
      const existing = new Set<string>();
      let lastEntry = -1;
      for (let i = filesIdx + 1; i < end; i++) {
        const m = /^\s*-\s*path:\s*(.+?)\s*$/.exec(lines[i]);
        if (m) {
          existing.add(normalizePath(m[1].replace(/^["']|["']$/g, '')));
          lastEntry = i;
        }
      }
      const toAdd = files.filter((f) => !existing.has(normalizePath(f)));
      if (toAdd.length) {
        let insertAt: number;
        let newLines: string[];
        if (/^\s*files:\s*\[\s*\]\s*$/.test(lines[filesIdx])) {
          newLines = [`${' '.repeat(filesIndent)}files:`, ...toAdd.map((f) => `${' '.repeat(entryIndent)}- path: ${f}`)];
          insertAt = filesIdx;
          lines.splice(filesIdx, 1, ...newLines);
          changed = true;
          notes.push(`已加入 ${toAdd.join(', ')}`);
        } else {
          insertAt = lastEntry >= 0 ? lastEntry + 1 : filesIdx + 1;
          newLines = toAdd.map((f) => `${' '.repeat(entryIndent)}- path: ${f}`);
          lines.splice(insertAt, 0, ...newLines);
          changed = true;
          notes.push(`已加入 ${toAdd.join(', ')}`);
        }
      }
    }
  }

  // ---- defines ----
  if (options.defines.length) {
    const targetsIdx = lines.findIndex((line) => /^\s*targets:\s*$/.test(line));
    if (targetsIdx < 0) {
      notes.push('未找到 targets 字段，未写入宏');
    } else {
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
        notes.push(`未找到编译目标 ${target}，未写入宏`);
      } else {
        let attrsIdx = -1;
        let attrsIndent = 0;
        for (let i = targetIdx + 1; i < lines.length; i++) {
          if (lines[i].trim() && indentOf(lines[i]) <= targetIndent) break;
          if (/^\s*cppPreprocessAttrs:\s*$/.test(lines[i])) {
            attrsIdx = i;
            attrsIndent = indentOf(lines[i]);
            break;
          }
        }
        if (attrsIdx < 0) {
          notes.push(`目标 ${target} 缺少 cppPreprocessAttrs，未写入宏`);
        } else {
          let defIdx = -1;
          let defIndent = 0;
          for (let i = attrsIdx + 1; i < lines.length; i++) {
            if (lines[i].trim() && indentOf(lines[i]) <= attrsIndent) break;
            if (/^\s*defineList:/.test(lines[i])) {
              defIdx = i;
              defIndent = indentOf(lines[i]);
              break;
            }
          }
          if (defIdx < 0) {
            notes.push(`目标 ${target} 缺少 defineList，未写入宏`);
          } else {
            const entryIndent = defIndent + 2;
            let existing: string[] = [];
            let insertAt = defIdx + 1;
            if (!/^\s*defineList:\s*\[\s*\]\s*$/.test(lines[defIdx])) {
              for (let i = defIdx + 1; i < lines.length; i++) {
                if (!lines[i].trim()) continue;
                if (indentOf(lines[i]) <= defIndent) break;
                const m = /^\s*-\s*(.+?)\s*$/.exec(lines[i]);
                if (m) {
                  existing.push(m[1]);
                  insertAt = i + 1;
                }
              }
            }
            const names = new Set(existing.map((e) => e.split('=')[0].trim().toUpperCase()));
            const toAdd = options.defines.filter((d) => !names.has(d.split('=')[0].trim().toUpperCase()));
            if (toAdd.length) {
              if (/^\s*defineList:\s*\[\s*\]\s*$/.test(lines[defIdx])) {
                lines.splice(
                  defIdx,
                  1,
                  `${' '.repeat(defIndent)}defineList:`,
                  ...toAdd.map((d) => `${' '.repeat(entryIndent)}- ${d}`)
                );
              } else {
                lines.splice(insertAt, 0, ...toAdd.map((d) => `${' '.repeat(entryIndent)}- ${d}`));
              }
              changed = true;
              notes.push(`已写入宏 ${toAdd.join(', ')}`);
            }
          }
        }
      }
    }
  }

  return { text: lines.join(eol), changed, notes };
}
