import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { MonitorRegistry } from '../monitor/session';

const CORE_NAME = 'UnifiedDownloader_core.exe';
const FALLBACK_DIRS = [
  'D:\\_software_green\\窗口版下载器_V1.25_精简联网版',
  'D:\\_software_green'
];

function progressBar(percent: number, width = 12): string {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

/** Locate the vendor CAN downloader core executable. */
export function findDownloader(root: string, configured: string): string | undefined {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (value: string): void => {
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(value);
  };

  push(configured);
  push(path.join(root, 'tools', CORE_NAME));
  for (const dir of FALLBACK_DIRS) push(path.join(dir, CORE_NAME));

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      const exe = stat.isDirectory() ? path.join(candidate, CORE_NAME) : candidate;
      if (fs.existsSync(exe)) return exe;
    } catch {
      // ignore
    }
  }

  for (const dir of FALLBACK_DIRS) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(dir, entry.name, CORE_NAME);
        if (fs.existsSync(exe)) return exe;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

/** Pick the newest .bin produced by EIDE (out/) or a build folder. */
export function findFirmware(root: string): string | undefined {
  const found: Array<{ file: string; mtime: number }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth < 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        walk(full, depth - 1);
      } else if (entry.name.toLowerCase().endsWith('.bin')) {
        try {
          found.push({ file: full, mtime: fs.statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };

  walk(path.join(root, 'out'), 0);
  walk(path.join(root, 'FLASH'), 0);
  walk(path.join(root, 'build'), 3);
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0]?.file;
}

export async function downloadFirmware(root: string, registry: MonitorRegistry, out: vscode.OutputChannel): Promise<void> {
  const config = vscode.workspace.getConfiguration('canMonitor');
  const exe = findDownloader(root, config.get<string>('downloaderPath', '') || '');
  if (!exe) {
    void vscode.window.showErrorMessage('CAN 下载: 未找到 UnifiedDownloader_core.exe，请在设置 canMonitor.downloaderPath 中指定。');
    return;
  }

  const firmware = findFirmware(root);
  if (!firmware) {
    void vscode.window.showErrorMessage('CAN 下载: 未找到 .bin 固件，请先用 EIDE 编译。');
    return;
  }

  if (vscode.debug.activeDebugSession?.type === 'can-monitor') {
    await vscode.debug.stopDebugging();
  }
  const session = registry.session;
  if (session) {
    out.appendLine('[download] 停止变量监控以释放 CAN 适配器');
    await session.close();
    registry.setSession(undefined);
  }

  const adapter = config.get<string>('downloadAdapter', 'gc') || 'gc';
  out.appendLine(`[download] ${firmware}`);
  out.appendLine(`[download] ${exe} --adapter ${adapter}`);
  out.show(true);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.text = '$(cloud-download) CAN 下载 0%';
  status.tooltip = firmware;
  status.show();

  let ok = false;
  try {
    ok = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'CAN 下载固件', cancellable: true },
      (progress, token) =>
        new Promise<boolean>((resolve) => {
          const child = spawn(exe, [firmware, '--adapter', adapter], {
            cwd: path.dirname(exe),
            windowsHide: true
          });
          let lastPercent = -1;
          let stderr = '';
          let output = '';

          const handle = (chunk: Buffer): void => {
            output += chunk.toString('utf8');
            for (const line of chunk.toString('utf8').split(/\r?\n/)) {
              if (!line.trim()) continue;
              out.appendLine(line);
              const m = /Progress:\s*(\d+)\/(\d+)/.exec(line);
              if (!m) continue;
              const sent = Number(m[1]);
              const total = Number(m[2]) || 1;
              const percent = Math.min(100, Math.floor((sent * 100) / total));
              status.text = `$(cloud-download) CAN ${progressBar(percent)} ${percent}%`;
              status.tooltip = `${(sent / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} KB`;
              if (percent !== lastPercent) {
                progress.report({
                  message: `${percent}%  ${(sent / 1024).toFixed(1)}/${(total / 1024).toFixed(1)} KB`,
                  increment: Math.max(0, percent - Math.max(0, lastPercent))
                });
                lastPercent = percent;
              }
            }
          };

          child.stdout.on('data', handle);
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
            handle(chunk);
          });
          token.onCancellationRequested(() => child.kill());
          child.on('error', (err) => {
            out.appendLine(`[download] 启动失败: ${err.message}`);
            resolve(false);
          });
          child.on('close', (code) => {
            // 下载器结束时会等待按键，无控制台时 ReadKey 抛异常并返回非 0 退出码，
            // 因此以输出中的“下载成功”为准。
            const succeeded = code === 0 || /下载成功/.test(output);
            if (succeeded) {
              out.appendLine('[download] 下载完成');
            } else {
              out.appendLine(`[download] 下载失败，退出码 ${code}${stderr ? `: ${stderr.trim()}` : ''}`);
            }
            resolve(succeeded);
          });
        })
    );
  } finally {
    status.dispose();
  }

  if (ok) {
    void vscode.window.showInformationMessage(`CAN 下载完成: ${path.basename(firmware)}`);
  } else {
    void vscode.window.showErrorMessage('CAN 下载失败，详情见“CAN 变量监控”输出面板。');
  }
}
