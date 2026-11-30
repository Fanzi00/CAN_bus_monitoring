import * as fs from 'fs';
import * as vscode from 'vscode';
import { CanDebugSession } from './dap/adapter';
import { DwarfSymbols } from './dwarf/types';
import { MonitorRegistry, MonitorSession } from './monitor/session';
import { adaptProject, findElf, pickWorkspaceFolder } from './project/adapt';
import { diagnoseAdapter } from './project/diagnose';
import { downloadFirmware } from './project/download';
import { WatchViewProvider } from './ui/watchView';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('CAN 变量监控');
  context.subscriptions.push(output);

  const registry = new MonitorRegistry();
  const log = (message: string): void => output.appendLine(`[can] ${message}`);
  context.subscriptions.push({ dispose: () => void registry.session?.close() });

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'canMonitor.connect';
  status.show();
  context.subscriptions.push(status);

  // 监视面板的三个操作放到状态栏，不占用调试界面。
  const addButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  addButton.text = '$(add) 添加变量';
  addButton.tooltip = 'CAN 监控: 添加监控变量';
  addButton.command = 'canMonitor.addWatch';
  const refreshButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  refreshButton.text = '$(refresh)';
  refreshButton.tooltip = 'CAN 监控: 刷新监视值';
  refreshButton.command = 'canMonitor.refresh';
  const clearButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
  clearButton.text = '$(clear-all)';
  clearButton.tooltip = 'CAN 监控: 清空监控变量';
  clearButton.command = 'canMonitor.clearWatch';
  const stopButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
  stopButton.text = '$(debug-stop) 停止监视';
  stopButton.tooltip = 'CAN 监控: 停止监视并断开连接';
  stopButton.command = 'canMonitor.disconnect';
  context.subscriptions.push(addButton, refreshButton, clearButton, stopButton);

  const updateStatus = (): void => {
    if (registry.session) {
      status.text = '$(pulse) CAN: 已连接';
      status.tooltip = 'CAN 变量监控已连接，点击打开实时变量视图';
      status.command = 'canMonitor.watch.focus';
      addButton.show();
      refreshButton.show();
      clearButton.show();
      stopButton.show();
    } else {
      status.text = '$(plug) CAN 监控: 连接目标';
      status.tooltip = '连接 CAN 监控目标并开始监视变量';
      status.command = 'canMonitor.connect';
      addButton.hide();
      refreshButton.hide();
      clearButton.hide();
      stopButton.hide();
    }
  };
  updateStatus();
  context.subscriptions.push(registry.onDidChange(updateStatus) as unknown as vscode.Disposable);

  const watch = new WatchViewProvider(context, registry);
  const tree = vscode.window.createTreeView('canMonitor.watch', {
    treeDataProvider: watch,
    showCollapseAll: true
  });
  watch.attach(tree);
  context.subscriptions.push(tree, watch);

  context.subscriptions.push(
    vscode.commands.registerCommand('canMonitor.adapt', async () => {
      try {
        await adaptProject(context, output);
      } catch (err) {
        const error = err as Error;
        log(`适配失败: ${error.stack ?? error.message}`);
        output.show(true);
        void vscode.window.showErrorMessage(`CAN 监控适配失败: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand('canMonitor.diagnose', async () => {
      try {
        await diagnoseAdapter(context, output);
      } catch (err) {
        const error = err as Error;
        log(`诊断失败: ${error.stack ?? error.message}`);
        output.show(true);
        void vscode.window.showErrorMessage(`CAN 适配器诊断失败: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand('canMonitor.download', async () => {
      try {
        const folder = pickWorkspaceFolder();
        if (!folder) {
          void vscode.window.showErrorMessage('CAN 监控: 请先打开工程文件夹。');
          return;
        }
        await downloadFirmware(folder.uri.fsPath, registry);
      } catch (err) {
        const error = err as Error;
        log(`下载失败: ${error.stack ?? error.message}`);
        output.show(true);
        void vscode.window.showErrorMessage(`CAN 下载失败: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand('canMonitor.addWatch', () => watch.addWatch()),
    vscode.commands.registerCommand('canMonitor.refresh', () => watch.refreshValues()),
    vscode.commands.registerCommand('canMonitor.clearWatch', () => watch.clear()),
    vscode.commands.registerCommand('canMonitor.removeWatch', (node) => watch.removeWatch(node)),
    vscode.commands.registerCommand('canMonitor.setValue', (node) => watch.setValue(node)),
    vscode.commands.registerCommand('canMonitor.connect', async () => {
      if (registry.session) {
        void vscode.commands.executeCommand('canMonitor.watch.focus');
        return;
      }
      try {
        const folder = pickWorkspaceFolder();
        if (!folder) {
          void vscode.window.showErrorMessage('CAN 监控: 请先打开工程文件夹。');
          return;
        }
        const elf = await findElf(folder.uri.fsPath);
        if (!elf) {
          void vscode.window.showErrorMessage('CAN 监控: 未找到 AXF/ELF 文件，请先编译或设置 canMonitor.elfPath。');
          return;
        }
        const symbols = DwarfSymbols.load(fs.readFileSync(elf));
        const session = await MonitorSession.connect(symbols, {
          adapter: 'gcan',
          bitrate: 250000,
          channel: 0,
          deviceType: 0,
          timeoutMs: 1000,
          pollIntervalMs: vscode.workspace.getConfiguration('canMonitor').get<number>('pollIntervalMs', 200),
          log
        });
        registry.setSession(session);
        log(`已连接目标，AXF: ${elf}，全局变量 ${symbols.globals.length} 个`);
      } catch (err) {
        const error = err as Error;
        log(`连接失败: ${error.stack ?? error.message}`);
        output.show(true);
        void vscode.window.showErrorMessage(`CAN 连接失败: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand('canMonitor.disconnect', async () => {
      const session = registry.session;
      registry.setSession(undefined);
      if (session) await session.close();
    }),
    vscode.commands.registerCommand('canMonitor.startDebug', async () => {
      if (vscode.debug.activeDebugSession?.type === 'can-monitor') {
        void vscode.commands.executeCommand('canMonitor.watch.focus');
        return;
      }
      const folder = pickWorkspaceFolder();
      if (!folder) {
        vscode.window.showErrorMessage('CAN 监控: 请先打开工程文件夹。');
        return;
      }
      await vscode.debug.startDebugging(folder, {
        type: 'can-monitor',
        request: 'launch',
        name: 'CAN 变量监控 (GCAN)',
        adapter: 'gcan',
        bitrate: 250000,
        channel: 0,
        deviceType: 0,
        pollIntervalMs: 200,
        timeoutMs: 1000
      });
    })
  );

  const nativeDir = vscode.Uri.joinPath(context.globalStorageUri, 'native').fsPath;
  const factory: vscode.DebugAdapterDescriptorFactory = {
    createDebugAdapterDescriptor(): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
      const session = new CanDebugSession({ registry, nativeDir, log });
      const adapter: vscode.DebugAdapter = {
        onDidSendMessage: (listener, thisArgs) => session.onDidSendMessage(listener, thisArgs),
        handleMessage: (message) => session.handleMessage(message as never),
        dispose: () => session.dispose()
      };
      return new vscode.DebugAdapterInlineImplementation(adapter);
    }
  };
  context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory('can-monitor', factory));

  const provider: vscode.DebugConfigurationProvider = {
    async resolveDebugConfiguration(folder, config): Promise<vscode.DebugConfiguration | undefined> {
      config.type = 'can-monitor';
      config.request = config.request ?? 'launch';
      config.name = config.name ?? 'CAN 变量监控 (GCAN)';
      const root = folder?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (typeof config.elf === 'string' && config.elf) {
        config.elf = expandPath(config.elf, folder);
      }
      if ((!config.elf || !fs.existsSync(config.elf)) && root) {
        const elf = await findElf(root);
        if (elf) config.elf = elf;
      }
      if (!config.elf) {
        vscode.window.showErrorMessage('CAN 监控: 未找到 .axf，请先编译工程。');
        return undefined;
      }
      if (!fs.existsSync(config.elf)) {
        vscode.window.showErrorMessage(`CAN 监控: AXF 文件不存在 ${config.elf}`);
        return undefined;
      }
      config.adapter = config.adapter ?? 'gcan';
      config.bitrate = config.bitrate ?? 250000;
      config.channel = config.channel ?? 0;
      config.deviceType = config.deviceType ?? 0;
      config.deviceIndex = config.deviceIndex ?? 0;
      config.pollIntervalMs = config.pollIntervalMs ?? 200;
      config.timeoutMs = config.timeoutMs ?? 400;
      return config;
    }
  };
  context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('can-monitor', provider));

  log('CAN 变量监控扩展已激活');
}

function expandPath(value: string, folder?: vscode.WorkspaceFolder): string {
  if (!folder) return value;
  return value
    .replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath)
    .replace(/\$\{workspaceFolderBasename\}/g, folder.name)
    .replace(/\$\{workspaceRoot\}/g, folder.uri.fsPath);
}

export function deactivate(): void {
  // nothing
}
