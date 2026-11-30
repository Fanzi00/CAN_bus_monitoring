import * as vscode from 'vscode';
import { GcanTransport } from '../can/gcan';
import { AgentInfo, MON, buildInfo, parseInfoAck } from '../monitor/protocol';

export async function diagnoseAdapter(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel
): Promise<void> {
  const settings = vscode.workspace.getConfiguration('canMonitor');
  const nativeDir = vscode.Uri.joinPath(context.globalStorageUri, 'native').fsPath;
  let resolveInfo: (info: AgentInfo) => void = () => undefined;
  const infoPromise = new Promise<AgentInfo>((resolve) => {
    resolveInfo = resolve;
  });
  const transport = new GcanTransport(
    {
      deviceType: 0,
      deviceIndex: 0,
      channel: 0,
      bitrate: 250000,
      gcanDllDir: settings.get<string>('gcanDllDir', '') || undefined,
      nativeDir,
      log: (m) => out.appendLine(`[can] ${m}`)
    },
    (frame) => {
      if (frame.id !== 0x7f1) return;
      if (frame.data[0] === MON.ackInfo) {
        const info = parseInfoAck(frame.data);
        if (info) resolveInfo(info);
      }
    }
  );

  out.show(true);
  out.appendLine('=== CAN 适配器检测 ===');
  try {
    const adapter = await transport.open();
    out.appendLine(`适配器: ${adapter.description}`);
    out.appendLine(`驱动: ${adapter.dllPath ?? '(未知)'}`);
    await transport.send(0x7f0, buildInfo(1));
    out.appendLine('已发送监控代理探测帧，等待目标应答...');
    const info = await Promise.race([
      infoPromise,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1200))
    ]);
    if (info) {
      out.appendLine(`目标监控代理: 版本 ${info.versionText} 协议 ${info.protocol} RAM配置 ${info.ramProfile}`);
      vscode.window.showInformationMessage(
        `CAN 适配器正常，目标监控代理在线（v${info.versionText}）`
      );
    } else {
      out.appendLine('未收到目标应答。请检查波特率、接线（CAN_H/CAN_L/GND）以及固件是否已适配。');
      vscode.window.showWarningMessage('CAN 卡已打开，但目标监控代理没有应答。');
    }
  } catch (err) {
    out.appendLine(`检测失败: ${(err as Error).message}`);
    vscode.window.showErrorMessage(`CAN 适配器检测失败: ${(err as Error).message}`);
  } finally {
    await transport.close();
  }
}
