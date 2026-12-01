import * as fs from 'fs';
import * as path from 'path';

/** Collect the C preprocessor defines from a Keil uvprojx/uvproj target. */
export function readKeilDefines(root: string, target = 'FLASH'): string[] {
  const candidates = [
    ...listByExt(root, '.uvprojx'),
    ...listByExt(root, '.uvproj')
  ];
  for (const file of candidates) {
    const defines = definesFromKeilXml(readKeilText(file), target);
    if (defines.length) return defines;
  }
  return [];
}

/** Locate the uvprojx/uvproj that contains the named target. */
export function findKeilProjectFile(root: string, target = 'FLASH'): string | undefined {
  const candidates = [...listByExt(root, '.uvprojx'), ...listByExt(root, '.uvproj')];
  return candidates.find((file) => {
    const xml = readKeilText(file);
    return new RegExp(`<TargetName>\\s*${target}\\s*</TargetName>`).test(xml);
  });
}

/** Parse `<Define>` of the `<Cads>` block inside the named `<Target>`. */
export function definesFromKeilXml(xml: string, target = 'FLASH'): string[] {
  const targets = xml.split(/<Target>/).slice(1);
  const wanted = target.trim().toUpperCase();
  for (const block of targets) {
    const name = /<TargetName>([\s\S]*?)<\/TargetName>/.exec(block)?.[1]?.trim() ?? '';
    if (name.toUpperCase() !== wanted) continue;
    const cads = /<Cads>([\s\S]*?)<\/Cads>/.exec(block)?.[1] ?? '';
    const define = /<Define>([\s\S]*?)<\/Define>/.exec(cads)?.[1] ?? '';
    return splitDefines(define);
  }
  return [];
}

export function splitDefines(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function listByExt(root: string, ext: string): string[] {
  try {
    return fs
      .readdirSync(root)
      .filter((name) => name.toLowerCase().endsWith(ext))
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

function readKeilText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
