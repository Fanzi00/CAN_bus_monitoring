export interface KeilProjectFile {
  name: string;
  /** 相对工程根的路径，例如 Src/can_monitor_agent.c */
  path: string;
  /** 1 = C 源文件；缺省为 1 */
  type?: number;
}

export interface KeilProjectPatchOptions {
  target?: string;
  group?: string;
  files: KeilProjectFile[];
  defines: string[];
}

export interface KeilProjectPatchResult {
  text: string;
  changed: boolean;
  notes: string[];
}

function toKeilPath(relative: string): string {
  const normalized = relative.replace(/\//g, '\\').replace(/^\.\\/, '');
  return `.\\${normalized}`;
}

function splitByExtension(value: string): Set<string> {
  return new Set(
    value
      .split(',')
      .map((item) => item.trim().split('=')[0].trim().toUpperCase())
      .filter(Boolean)
  );
}

/** 幂等地把代理源码和宏写进 uvprojx，让 Keil 与 EIDE 两侧配置等价。 */
export function patchKeilProjectXml(xml: string, options: KeilProjectPatchOptions): KeilProjectPatchResult {
  const eol = xml.includes('\r\n') ? '\r\n' : '\n';
  const target = (options.target ?? 'FLASH').trim();
  const group = options.group ?? 'Source Code';
  const notes: string[] = [];
  let changed = false;

  const blocks = xml.split(/(?=<Target>)/);
  const index = blocks.findIndex(
    (block) => block.startsWith('<Target>') && new RegExp(`<TargetName>\\s*${target}\\s*</TargetName>`).test(block)
  );
  if (index < 0) {
    return { text: xml, changed: false, notes: [`Keil 工程未找到目标 ${target}`] };
  }
  let block = blocks[index];

  // ---- 宏 ----
  if (options.defines.length) {
    const groupsIdx = block.indexOf('<Groups>');
    const cadsIdx = block.indexOf('<Cads>');
    const cadsEnd = cadsIdx >= 0 ? block.indexOf('</Cads>', cadsIdx) : -1;
    if (cadsIdx < 0 || cadsEnd < 0 || (groupsIdx >= 0 && cadsIdx > groupsIdx)) {
      notes.push(`目标 ${target} 缺少 Cads，未写入宏`);
    } else {
      const cads = block.slice(cadsIdx, cadsEnd);
      const defineMatch = /<Define>([\s\S]*?)<\/Define>/.exec(cads);
      if (!defineMatch) {
        notes.push(`目标 ${target} 缺少 Define，未写入宏`);
      } else {
        const existing = defineMatch[1].trim();
        const names = splitByExtension(existing);
        const toAdd = options.defines.filter((item) => !names.has(item.split('=')[0].trim().toUpperCase()));
        if (toAdd.length) {
          const merged = [existing, ...toAdd].filter(Boolean).join(',');
          const updatedCads =
            cads.slice(0, defineMatch.index) +
            `<Define>${merged}</Define>` +
            cads.slice(defineMatch.index + defineMatch[0].length);
          block = block.slice(0, cadsIdx) + updatedCads + block.slice(cadsEnd);
          changed = true;
          notes.push(`uvprojx ${target}: 已写入宏 ${toAdd.join(', ')}`);
        }
      }
    }
  }

  // ---- 源文件 ----
  if (options.files.length) {
    const groupRe = new RegExp(`<GroupName>\\s*${group}\\s*</GroupName>`);
    const groupMatch = groupRe.exec(block);
    if (!groupMatch) {
      notes.push(`uvprojx 未找到分组 ${group}，未加入源文件`);
    } else {
      const filesStart = block.indexOf('<Files>', groupMatch.index);
      const filesEnd = filesStart >= 0 ? block.indexOf('</Files>', filesStart) : -1;
      if (filesStart < 0 || filesEnd < 0) {
        notes.push(`uvprojx 分组 ${group} 缺少 Files 节点`);
      } else {
        const section = block.slice(filesStart, filesEnd);
        const existing = new Set<string>();
        const pathRe = /<FilePath>([\s\S]*?)<\/FilePath>/g;
        let pathMatch: RegExpExecArray | null;
        while ((pathMatch = pathRe.exec(section))) {
          existing.add(pathMatch[1].trim().replace(/\//g, '\\').toLowerCase());
        }
        const missing = options.files.filter((file) => !existing.has(toKeilPath(file.path).toLowerCase()));
        if (missing.length) {
          const fileIndent = /\r?\n([ \t]*)<File>/.exec(section)?.[1] ?? '            ';
          const itemIndent = `${fileIndent}  `;
          const inserted = missing
            .map((file) =>
              [
                `${fileIndent}<File>`,
                `${itemIndent}<FileName>${file.name}</FileName>`,
                `${itemIndent}<FileType>${file.type ?? 1}</FileType>`,
                `${itemIndent}<FilePath>${toKeilPath(file.path)}</FilePath>`,
                `${fileIndent}</File>`
              ].join(eol)
            )
            .join(eol);
          const lineStart = block.lastIndexOf(eol, filesEnd) + eol.length;
          const indent = block.slice(lineStart, filesEnd);
          const insertion = `${inserted}${eol}${indent}`;
          block = block.slice(0, filesEnd) + insertion + block.slice(filesEnd);
          changed = true;
          notes.push(`uvprojx ${target}: 已加入 ${missing.map((f) => f.name).join(', ')}`);
        }
      }
    }
  }

  if (!changed) return { text: xml, changed: false, notes };
  blocks[index] = block;
  return { text: blocks.join(''), changed: true, notes };
}
