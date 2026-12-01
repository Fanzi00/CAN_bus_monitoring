import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as jsonc from 'jsonc-parser';
import { patchEide } from './eide';
import { patchEideRomStart } from './eideMemory';
import { patchKeilProjectXml } from './keilProject';
import { ensureCanMonitorHook } from './mainHook';
import { findKeilProjectFile, readKeilDefines } from './keil';
import { PatchOutcome, patchCanC, patchCanOpenC, readSource, writeSource } from './sourcePatch';

const ADAPTED_DEFINES = [
  'CAN_MONITOR_NATIVE',
  'UART_BRIDGE_RX_AUTODETECT=1',
  'UART_BRIDGE_STORE_COPIES=2',
  'UART_BRIDGE_STORE_SYSTEM_INFO=0'
];

const AGENT_NAME = 'can_monitor_agent.c';

export async function adaptProject(context: vscode.ExtensionContext, out: vscode.OutputChannel): Promise<void> {
  const folder = pickWorkspaceFolder();
  if (!folder) {
    vscode.window.showErrorMessage('CAN 监控: 请先打开一个工程文件夹。');
    return;
  }
  const root = folder.uri.fsPath;
  out.appendLine(`[adapt] 开始适配 ${root}`);
  out.show(true);
  const eidePath = path.join(root, '.eide', 'eide.yml');
  if (!fs.existsSync(eidePath)) {
    vscode.window.showErrorMessage(
      'CAN 监控: 未找到 EIDE 工程（.eide/eide.yml）。请先用 EIDE 打开或初始化该工程。'
    );
    return;
  }

  const mainC = await locateMainC(root);
  if (!mainC) {
    vscode.window.showErrorMessage('CAN 监控: 未找到包含 main() 的源文件。');
    return;
  }
  const srcDir = path.dirname(mainC);
  const templatePath = context.asAbsolutePath(path.join('resources', 'agent', AGENT_NAME));
  if (!fs.existsSync(templatePath)) {
    vscode.window.showErrorMessage(`CAN 监控: 插件缺少代理模板 ${templatePath}`);
    return;
  }

  const notes: string[] = [];
  const agentDest = path.join(srcDir, AGENT_NAME);
  const template = fs.readFileSync(templatePath, 'utf8');
  if (fs.existsSync(agentDest)) {
    const current = fs.readFileSync(agentDest, 'utf8');
    if (current === template) {
      notes.push('监控代理已是最新');
    } else if (current.includes('This is a tool-owned file')) {
      fs.writeFileSync(agentDest, template, 'utf8');
      notes.push('已更新监控代理 can_monitor_agent.c');
    } else {
      notes.push('已存在非托管版本的 can_monitor_agent.c，未覆盖');
    }
  } else {
    fs.writeFileSync(agentDest, template, 'utf8');
    notes.push('已添加监控代理 can_monitor_agent.c');
  }

  const uartBridge = path.join(srcDir, 'UartBridge.c');
  const adaptedByKeil = fs.existsSync(uartBridge);
  const files = [toWorkspaceRelative(root, agentDest)];
  if (adaptedByKeil) files.push(toWorkspaceRelative(root, uartBridge));

  const target = vscode.workspace.getConfiguration('canMonitor').get<string>('adaptTarget', 'FLASH') || 'FLASH';
  const settingDefines = vscode.workspace
    .getConfiguration('canMonitor')
    .get<string[]>('agentDefines', [])
    .filter(Boolean);
  const keilDefines = readKeilDefines(root, target);
  const fallbackDefines = adaptedByKeil ? ADAPTED_DEFINES : ['CAN_MONITOR_NATIVE'];
  const defines = dedupeDefines([...(keilDefines.length ? keilDefines : fallbackDefines), ...settingDefines]);
  if (keilDefines.length) {
    notes.push(`已从 Keil 工程读取宏 ${keilDefines.join(', ')}`);
  } else {
    notes.push('未在 Keil 工程中找到宏，使用内置适配宏');
  }

  // 代理默认按 CAN_SendXLen 发送；不同工程的发送接口各不相同，需要按实际定义选择。
  const sendStyle = await detectCanSendStyle(root);
  if (sendStyle && !defines.some((d) => /^CAN_MONITOR_CAN1_SEND_STYLE\b/i.test(d))) {
    defines.push(`CAN_MONITOR_CAN1_SEND_STYLE=${sendStyle.style}`);
    notes.push(`已识别 CAN 发送接口 ${sendStyle.evidence}，使用发送样式 ${sendStyle.style}`);
  }

  const yamlText = fs.readFileSync(eidePath, 'utf8');
  const patched = patchEide(yamlText, { files, defines, target });
  if (patched.changed) {
    fs.writeFileSync(eidePath, patched.text, 'utf8');
    notes.push(...patched.notes);
  } else {
    notes.push('EIDE 工程已包含所需源码与宏');
  }

  const keilProject = findKeilProjectFile(root, target);
  if (keilProject) {
    const xml = fs.readFileSync(keilProject, 'latin1');
    const keilFiles = [{ name: AGENT_NAME, path: toWorkspaceRelative(root, agentDest) }];
    if (adaptedByKeil) {
      keilFiles.push({ name: 'UartBridge.c', path: toWorkspaceRelative(root, uartBridge) });
    }
    const result = patchKeilProjectXml(xml, { target, files: keilFiles, defines });
    if (result.changed) {
      fs.writeFileSync(keilProject, result.text, 'latin1');
      notes.push(...result.notes);
    } else {
      notes.push('Keil 工程已包含所需源码与宏');
    }
  } else {
    notes.push('未找到 uvprojx/uvproj，未同步 Keil 工程');
  }

  // Keil 侧让监控稳定的源码修复，插件侧必须同样应用，否则代理收不到/发不出应答。
  const sourcePatches: Array<[string, (text: string) => PatchOutcome]> = [
    ['can.c', patchCanC],
    ['CanOpen.c', patchCanOpenC]
  ];
  for (const [name, patch] of sourcePatches) {
    const file = path.join(srcDir, name);
    if (!fs.existsSync(file)) continue;
    const before = readSource(file);
    const result = patch(before);
    if (result.changed) {
      writeSource(file, result.text);
      notes.push(...result.notes);
    }
  }

  // 默认不改链接地址，保持与 Keil/现有 EIDE 工程一致；需要分离 Boot 时再配置 linkBase。
  const linkBase = vscode.workspace.getConfiguration('canMonitor').get<string>('linkBase', '') || '';
  if (linkBase) {
    const rom = patchEideRomStart(fs.readFileSync(eidePath, 'utf8'), target, linkBase);
    if (rom.changed) {
      fs.writeFileSync(eidePath, rom.text, 'utf8');
      notes.push(...rom.notes);
    }
  }

  // EIDE 运行期间会用内存中的工程模型回写 eide.yml，可能覆盖外部修改；写入后必须复核。
  const verifyText = fs.readFileSync(eidePath, 'utf8');
  const normalized = (value: string): string => value.replace(/\\/g, '/').toLowerCase();
  const verifySource = normalized(verifyText);
  const missing = [
    ...files.filter((f) => !verifySource.includes(normalized(f))),
    ...defines.filter((d) => !verifyText.includes(d.split('=')[0].trim()))
  ];
  const eidePersisted = missing.length === 0;
  if (!eidePersisted) {
    notes.push(`EIDE 工程未保存 ${missing.join(', ')}，请重载窗口后重新适配`);
  }

  const mainText = readSource(mainC);
  if (mainText.includes('ï¿½')) {
    notes.push(`${path.basename(mainC)} 中存在被写坏的字符，请先 git checkout -- ${toWorkspaceRelative(root, mainC)} 再重新适配`);
  }
  const hooked = ensureCanMonitorHook(mainText);
  if (hooked.changed) {
    writeSource(mainC, hooked.text);
    notes.push(`已在 ${path.basename(mainC)} 中加入 CanMonitor_Process() 调用`);
  }
  if (hooked.note) notes.push(hooked.note);

  const elf = await findElf(root);
  if (elf) {
    await ensureLaunchConfig(root, elf);
    notes.push('已写入 .vscode/launch.json 调试配置');
  } else {
    notes.push('未找到 .axf，请先编译一次后再添加调试配置');
  }

  out.appendLine(`[adapt] ${folder.name}`);
  for (const note of notes) out.appendLine(`  - ${note}`);
  out.show(true);

  const retry = patched.changed || !eidePersisted;
  const actions = [
    ...(retry ? ['重载窗口'] : []),
    ...(elf ? ['开始监控'] : []),
    '构建工程'
  ];
  const text = `CAN 监控适配完成：${notes.join('；')}${retry ? '；EIDE 会用内存中的工程模型回写配置，必须重载窗口后再编译' : ''}`;
  const action = retry
    ? await vscode.window.showWarningMessage(text, ...actions)
    : await vscode.window.showInformationMessage(text, ...actions);
  if (action === '重载窗口') {
    void vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (action === '构建工程') {
    void vscode.commands.executeCommand('eide.project.build');
  } else if (action === '开始监控' && elf) {
    void vscode.debug.startDebugging(folder, {
      type: 'can-monitor',
      request: 'launch',
      name: 'CAN 变量监控 (GCAN)',
      elf: toWorkspacePath(root, elf),
      adapter: 'gcan',
      bitrate: 250000,
      channel: 0,
      deviceType: 0,
      pollIntervalMs: 200,
      timeoutMs: 1000
    });
  }
}

export function pickWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) return folder;
  }
  return vscode.workspace.workspaceFolders?.[0];
}

/** 通过工程源码中真实存在的发送函数定义，判断代理应使用的 CAN 发送样式。 */
async function detectCanSendStyle(root: string): Promise<{ style: number; evidence: string } | undefined> {
  const candidates = [
    { style: 1, evidence: 'CAN_SendXLen', re: /\bCAN_SendXLen\s*\([^;{]*\)\s*\{/ },
    { style: 2, evidence: 'CAN_SendLen', re: /\bCAN_SendLen\s*\([^;{]*\)\s*\{/ },
    { style: 3, evidence: 'CAN_Send', re: /\bCAN_Send\s*\([^;{]*\)\s*\{/ },
    { style: 4, evidence: 'CAN1_SendMessage', re: /\bCAN1_SendMessage\s*\([^;{]*\)\s*\{/ }
  ];
  const uris = await vscode.workspace.findFiles(
    '**/*.{c,h}',
    '**/{build,out,Objects,.git,node_modules,.eide}/**',
    400
  );
  const texts: string[] = [];
  for (const uri of uris) {
    if (!uri.fsPath.startsWith(root)) continue;
    const base = path.basename(uri.fsPath).toLowerCase();
    // 代理自身带有各发送样式的声明，不能作为识别依据
    if (base === AGENT_NAME || base === 'uartbridge.c') continue;
    try {
      if (fs.statSync(uri.fsPath).size > 1024 * 1024) continue;
      texts.push(fs.readFileSync(uri.fsPath, 'utf8'));
    } catch {
      // ignore
    }
  }
  const joined = texts.join('\n');
  const hit = candidates.find((c) => c.re.test(joined));
  return hit ? { style: hit.style, evidence: hit.evidence } : undefined;
}

async function locateMainC(root: string): Promise<string | undefined> {
  const found = await vscode.workspace.findFiles('**/main.c', '**/{build,out,Objects,.git,node_modules}/**');
  const preferred = found.find((uri) => /[\\/]Src[\\/]main\.c$/i.test(uri.fsPath));
  const ordered = preferred ? [preferred, ...found.filter((u) => u !== preferred)] : found;
  for (const uri of ordered) {
    if (uri.fsPath.startsWith(root)) {
      try {
        if (/\b(?:int|void)\s+main\s*\(/.test(fs.readFileSync(uri.fsPath, 'utf8'))) return uri.fsPath;
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

export async function findElf(root: string): Promise<string | undefined> {
  const patterns = ['FLASH/*.axf', 'build/**/*.axf', 'Objects/*.axf', '**/*.axf'];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const pattern of patterns) {
    const files = await vscode.workspace.findFiles(
      pattern,
      '**/{.git,node_modules,out}/**',
      50
    );
    for (const uri of files) {
      const file = uri.fsPath;
      if (!file.toLowerCase().endsWith('.axf') || file.toLowerCase().endsWith('.axf.bak')) continue;
      if (seen.has(file)) continue;
      seen.add(file);
      candidates.push(file);
    }
  }
  // 同一个工程里往往同时存在 Keil 与 EIDE 的输出目录，取最新生成的那个才与刚烧录的固件对应。
  if (candidates.length) {
    candidates.sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });
    return candidates[0];
  }
  const fallback = vscode.workspace.getConfiguration('canMonitor').get<string>('elfPath', '');
  if (fallback) {
    const abs = path.isAbsolute(fallback) ? fallback : path.join(root, fallback);
    if (fs.existsSync(abs)) return abs;
  }
  return undefined;
}

export function toWorkspacePath(root: string, absolute: string): string {
  const rel = path.relative(root, absolute).replace(/\\/g, '/');
  return `\${workspaceFolder}/${rel}`;
}

function toWorkspaceRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).replace(/\\/g, '/');
}

function dedupeDefines(defines: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const define of defines) {
    const name = define.split('=')[0].trim().toUpperCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(define.trim());
  }
  return out;
}

async function ensureLaunchConfig(root: string, elfPath: string): Promise<void> {
  const dir = path.join(root, '.vscode');
  const file = path.join(dir, 'launch.json');
  let text = '{\n  "version": "0.2.0",\n  "configurations": []\n}\n';
  if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  if (jsonc.parse(text) === undefined) {
    text = '{\n  "version": "0.2.0",\n  "configurations": []\n}\n';
  }
  const parsed = jsonc.parse(text) as { configurations?: Array<Record<string, unknown>> } | undefined;
  const configs = Array.isArray(parsed?.configurations) ? parsed!.configurations! : [];
  const index = configs.findIndex((c) => c.type === 'can-monitor');
  const config = {
    type: 'can-monitor',
    request: 'launch',
    name: 'CAN 变量监控 (GCAN)',
    elf: toWorkspacePath(root, elfPath),
    adapter: 'gcan',
    bitrate: 250000,
    channel: 0,
    deviceType: 0,
    pollIntervalMs: 200,
    timeoutMs: 400
  };
  const edits = index >= 0
    ? jsonc.modify(text, ['configurations', index], config, { formattingOptions: { insertSpaces: true, tabSize: 2 } })
    : jsonc.modify(text, ['configurations', configs.length], config, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  const updated = jsonc.applyEdits(text, edits);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, updated, 'utf8');
}
