import * as vscode from 'vscode';
import { GcanTransport } from '../can/gcan';
import { AdapterInfo, CanTransportOptions } from '../can/types';
import { AgentInfo, MON, buildInfo, parseInfoAck } from '../monitor/protocol';

interface ProbeResult {
  adapter: AdapterInfo;
  info?: AgentInfo;
}

async function probeChannel(options: CanTransportOptions, out: vscode.OutputChannel): Promise<ProbeResult> {
  let resolveInfo: (info: AgentInfo) => void = () => undefined;
  const infoPromise = new Promise<AgentInfo>((resolve) => {
    resolveInfo = resolve;
  });
  const transport = new GcanTransport(options, (frame) => {
    if (frame.id !== 0x7f1) return;
    if (frame.data[0] === MON.ackInfo) {
      const info = parseInfoAck(frame.data);
      if (info) resolveInfo(info);
    }
  });
  try {
    const adapter = await transport.open();
    out.appendLine(`通道 CH${(options.channel ?? 0) + 1} 已打开: ${adapter.description}`);
    await transport.send(0x7f0, buildInfo(1));
    const info = await Promise.race([
      infoPromise,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1200))
    ]);
    return { adapter, info };
  } finally {
    await transport.close();
  }
}

export async function diagnoseAdapter(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel
): Promise<void> {
  const settings = vscode.workspace.getConfiguration('canMonitor');
  const nativeDir = vscode.Uri.joinPath(context.globalStorageUri, 'native').fsPath;
  const base = {
    deviceType: 0,
    deviceIndex: 0,
    bitrate: 250000,
    gcanDllDir: settings.get<string>('gcanDllDir', '') || undefined,
    nativeDir,
    log: (m: string) => out.appendLine(`[can] ${m}`)
  };

  out.show(true);
  out.appendLine('=== CAN 适配器检测（250kbps，逐通道探测） ===');
  let opened = false;
  try {
    for (const channel of [0, 1]) {
      let result: ProbeResult;
      try {
        result = await probeChannel({ ...base, channel }, out);
      } catch (err) {
        out.appendLine(`CH${channel + 1} 打开失败: ${(err as Error).message}`);
        if (!opened) {
          vscode.window.showErrorMessage(`CAN 适配器打开失败: ${(err as Error).message}`);
          return;
        }
        continue;
      }
      opened = true;
      out.appendLine(`驱动: ${result.adapter.dllPath ?? '(未知)'}`);
      if (result.info) {
        out.appendLine(
          `CH${channel + 1} 目标监控代理在线: 版本 ${result.info.versionText} 协议 ${result.info.protocol} RAM配置 ${result.info.ramProfile}`
        );
        vscode.window.showInformationMessage(
          `CAN 监控在线：${result.adapter.description}，目标代理 v${result.info.versionText}`
        );
        return;
      }
      out.appendLine(`CH${channel + 1} 未收到目标应答。`);
    }
    out.appendLine('所有通道均未收到目标应答。请检查：波特率、CAN_H/CAN_L/GND 接线、固件是否已适配并重新烧录。');
    vscode.window.showWarningMessage('CAN 卡已打开，但目标监控代理没有应答。');
  } finally {
    out.appendLine('=== 检测结束 ===');
  }
}
