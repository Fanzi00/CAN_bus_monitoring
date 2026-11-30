import * as fs from 'fs';
import * as path from 'path';
import {
  DebugSession,
  InitializedEvent,
  InvalidatedEvent,
  OutputEvent,
  StackFrame,
  StoppedEvent,
  TerminatedEvent,
  Thread
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import { DwarfSymbols, TypeInfo } from '../dwarf/types';
import { MonitorRegistry, MonitorSession } from '../monitor/session';
import {
  childrenOf,
  formatNodeValue,
  nodeFromGlobal,
  resolveExpression,
  splitAssignment,
  typeLabel,
  unwrapType,
  VarNode,
  writeNodeValue
} from '../symbols/value';

export interface CanLaunchArguments extends DebugProtocol.LaunchRequestArguments {
  elf: string;
  adapter?: 'gcan' | 'mock';
  deviceType?: number;
  deviceIndex?: number;
  channel?: number;
  bitrate?: number;
  timing0?: number;
  timing1?: number;
  requestId?: number;
  responseId?: number;
  tableId?: number;
  snapshotBaseId?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  autoRefreshMs?: number;
  mockMemoryFile?: string;
  gcanDllDir?: string;
}

export interface CanDebugSessionDeps {
  registry: MonitorRegistry;
  nativeDir?: string;
  log?: (message: string) => void;
}

type RefTarget = VarNode | { scope: true };

const GLOBALS_REF = 1;
const MAX_GLOBALS = 500;

export class CanDebugSession extends DebugSession {
  private symbols?: DwarfSymbols;
  private monitor?: MonitorSession;
  private readonly refs = new Map<number, RefTarget>();
  private readonly pathRefs = new Map<string, number>();
  private nextRef = 2;
  private launched = false;
  private announcedStop = false;
  private elfPath = '';
  private refreshTimer?: NodeJS.Timeout;
  private refreshMs = 600;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: CanDebugSessionDeps) {
    super();
    this.log = deps.log ?? (() => undefined);
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
  }

  protected override initializeRequest(
    response: DebugProtocol.InitializeResponse,
    args: DebugProtocol.InitializeRequestArguments
  ): void {
    response.body = response.body ?? {};
    response.body.supportsConfigurationDoneRequest = true;
    response.body.supportsEvaluateForHovers = true;
    response.body.supportsSetVariable = true;
    response.body.supportsSetExpression = true;
    response.body.supportsTerminateRequest = true;
    response.body.supportsRestartRequest = false;
    (response.body as DebugProtocol.Capabilities & { supportsInvalidatedEvent?: boolean }).supportsInvalidatedEvent = true;
    response.body.supportTerminateDebuggee = true;
    this.sendResponse(response);
  }

  protected override async launchRequest(response: DebugProtocol.LaunchResponse, args: CanLaunchArguments): Promise<void> {
    await this.startSession(response, args);
  }

  protected override async attachRequest(response: DebugProtocol.AttachResponse, args: CanLaunchArguments): Promise<void> {
    await this.startSession(response, args);
  }

  private async startSession(
    response: DebugProtocol.Response,
    args: CanLaunchArguments
  ): Promise<void> {
    let monitor: MonitorSession | undefined;
    try {
      if (!args.elf) throw new Error('缺少 elf 参数（AXF 文件路径）');
      const elfPath = path.isAbsolute(args.elf) ? args.elf : path.resolve(args.elf);
      if (!fs.existsSync(elfPath)) throw new Error(`AXF 文件不存在: ${elfPath}`);
      const symbols = DwarfSymbols.load(fs.readFileSync(elfPath));
      if (!symbols.globals.length) {
        throw new Error('AXF 中没有找到带固定 RAM 地址的全局变量，请确认使用 -g/调试模式编译');
      }

      const adapter = args.adapter ?? 'gcan';
      monitor = new MonitorSession(symbols, {
        adapter,
        deviceType: args.deviceType,
        deviceIndex: args.deviceIndex,
        channel: args.channel,
        bitrate: args.bitrate,
        timing0: args.timing0,
        timing1: args.timing1,
        requestId: args.requestId,
        responseId: args.responseId,
        pollIntervalMs: args.pollIntervalMs,
        timeoutMs: args.timeoutMs,
        mockMemoryFile: args.mockMemoryFile,
        gcanDllDir: args.gcanDllDir,
        nativeDir: this.deps.nativeDir,
        log: (m) => this.log(m)
      });
      const adapterInfo = await monitor.open();

      this.symbols = symbols;
      this.monitor = monitor;
      this.elfPath = elfPath;
      this.refs.clear();
      this.pathRefs.clear();
      this.nextRef = 2;
      this.refs.set(GLOBALS_REF, { scope: true });
      this.launched = true;
      this.announcedStop = false;
      this.refreshMs = args.autoRefreshMs ?? 0;
      this.deps.registry.setSession(monitor);

      this.sendResponse(response);
      this.sendEvent(new InitializedEvent());
      this.sendEvent(
        new OutputEvent(
          `CAN 变量监控已连接\n` +
            `适配器: ${adapterInfo.description}\n` +
            `AXF: ${elfPath}\n` +
            `全局变量: ${symbols.globals.length} 个${
              symbols.duplicates.length ? `（忽略重名 ${symbols.duplicates.length} 个）` : ''
            }\n`,
          'console'
        )
      );
      this.log(`session started, globals=${symbols.globals.length}`);
      this.startRefreshTimer();
    } catch (err) {
      if (monitor) {
        try {
          await monitor.close();
        } catch {
          // ignore
        }
      }
      this.sendEvent(new OutputEvent(`启动 CAN 变量监控失败: ${(err as Error).message}\n`, 'stderr'));
      this.sendErrorResponse(response, 1, (err as Error).message);
      this.sendEvent(new TerminatedEvent());
    }
  }

  protected override configurationDoneRequest(
    response: DebugProtocol.ConfigurationDoneResponse,
    _args: DebugProtocol.ConfigurationDoneArguments
  ): void {
    this.sendResponse(response);
    if (this.launched && !this.announcedStop) {
      this.announcedStop = true;
      this.sendStopped('entry');
    }
  }

  protected override threadsRequest(response: DebugProtocol.ThreadsResponse): void {
    response.body = { threads: [new Thread(1, 'CAN 目标 (运行中 · 仅监控)')] };
    this.sendResponse(response);
  }

  protected override stackTraceRequest(
    response: DebugProtocol.StackTraceResponse,
    _args: DebugProtocol.StackTraceArguments
  ): void {
    response.body = {
      stackFrames: [new StackFrame(1, 'main (CAN 实时监控)', undefined, 1, 1)],
      totalFrames: 1
    };
    this.sendResponse(response);
  }

  protected override scopesRequest(response: DebugProtocol.ScopesResponse, _args: DebugProtocol.ScopesArguments): void {
    // 变量统一在“监视(WATCH)”中添加，避免一次性请求上千个全局变量拖垮 CAN 链路。
    response.body = { scopes: [] };
    this.sendResponse(response);
  }

  protected override variablesRequest(
    response: DebugProtocol.VariablesResponse,
    args: DebugProtocol.VariablesArguments
  ): void {
    this.sendVariables(response, args).catch((err) => {
      this.sendErrorResponse(response, 1, (err as Error).message);
    });
  }

  private async sendVariables(
    response: DebugProtocol.VariablesResponse,
    args: DebugProtocol.VariablesArguments
  ): Promise<void> {
    const monitor = this.monitor;
    const symbols = this.symbols;
    if (!monitor || !symbols) {
      response.body = { variables: [] };
      this.sendResponse(response);
      return;
    }
    const target = this.refs.get(args.variablesReference);
    if (!target) {
      response.body = { variables: [] };
      this.sendResponse(response);
      return;
    }
    let nodes: VarNode[];
    let truncated = 0;
    if ('scope' in target) {
      truncated = Math.max(0, symbols.globals.length - MAX_GLOBALS);
      nodes = symbols.globals.slice(0, MAX_GLOBALS).map(nodeFromGlobal);
    } else {
      nodes = childrenOf(target);
    }
    const variables = await Promise.all(
      nodes.map(async (node) => {
        const type = unwrapType(node.type);
        const children = childrenOf(node);
        const value = await formatNodeValue(node, monitor);
        const v: DebugProtocol.Variable = {
          name: node.name,
          value,
          type: `${typeLabel(node)}${node.bitSize ? ` : ${node.bitSize}` : ''}`,
          variablesReference: children.length ? this.refFor(node) : 0,
          evaluateName: node.path,
          memoryReference: node.addr !== undefined ? `0x${node.addr.toString(16).toUpperCase()}` : undefined
        };
        if (children.length) v.namedVariables = children.length;
        return v;
      })
    );
    response.body = { variables };
    if (truncated) {
      variables.push({
        name: `<还有 ${truncated} 个全局变量>`,
        value: '在“监视”或侧边栏表达式中按名称查看',
        type: '',
        variablesReference: 0
      });
    }
    this.sendResponse(response);
  }

  protected override async evaluateRequest(
    response: DebugProtocol.EvaluateResponse,
    args: DebugProtocol.EvaluateArguments
  ): Promise<void> {
    const monitor = this.monitor;
    const symbols = this.symbols;
    if (!monitor || !symbols) {
      this.log(`求值失败 ${args.expression}: 监控会话尚未启动`);
      this.sendErrorResponse(response, 1, '监控会话尚未启动');
      return;
    }
    try {
      const assignment = splitAssignment(args.expression);
      if (assignment) {
        const { node } = resolveExpression(assignment.lhs, symbols);
        const value = await writeNodeValue(node, assignment.rhs, monitor);
        response.body = {
          result: value,
          type: typeLabel(node),
          variablesReference: childrenOf(node).length ? this.refFor(node) : 0
        };
        this.sendResponse(response);
        return;
      }
      const { node } = resolveExpression(args.expression, symbols);
      const value = await formatNodeValue(node, monitor);
      response.body = {
        result: value,
        type: typeLabel(node),
        variablesReference: childrenOf(node).length ? this.refFor(node) : 0,
        memoryReference: node.addr !== undefined ? `0x${node.addr.toString(16).toUpperCase()}` : undefined
      };
      this.sendResponse(response);
      this.log(`求值 ${args.expression} = ${String(value).slice(0, 60)}`);
    } catch (err) {
      // 监视面板会周期刷新，失败时返回占位值而不是错误响应，避免大量超时弹窗。
      const message = (err as Error).message;
      this.log(`求值失败 ${args.expression}: ${message}`);
      response.body = { result: `<${message}>`, variablesReference: 0 };
      this.sendResponse(response);
    }
  }

  protected override async setVariableRequest(
    response: DebugProtocol.SetVariableResponse,
    args: DebugProtocol.SetVariableArguments
  ): Promise<void> {
    const monitor = this.monitor;
    const symbols = this.symbols;
    if (!monitor || !symbols) {
      this.sendErrorResponse(response, 1, '监控会话尚未启动');
      return;
    }
    try {
      const target = this.refs.get(args.variablesReference);
      let node: VarNode | undefined;
      if (!target) throw new Error('无效的变量引用');
      if ('scope' in target) {
        const global = symbols.findGlobal(args.name);
        if (!global) throw new Error(`未找到变量 ${args.name}`);
        node = nodeFromGlobal(global);
      } else {
        node = childrenOf(target).find((child) => child.name === args.name);
        if (!node) throw new Error(`未找到成员 ${args.name}`);
      }
      const value = await writeNodeValue(node, args.value, monitor);
      response.body = {
        value,
        type: typeLabel(node),
        variablesReference: childrenOf(node).length ? this.refFor(node) : 0
      };
      this.sendResponse(response);
    } catch (err) {
      this.sendErrorResponse(response, 1, (err as Error).message);
    }
  }

  protected override async setExpressionRequest(
    response: DebugProtocol.SetExpressionResponse,
    args: DebugProtocol.SetExpressionArguments
  ): Promise<void> {
    const monitor = this.monitor;
    const symbols = this.symbols;
    if (!monitor || !symbols) {
      this.sendErrorResponse(response, 1, '监控会话尚未启动');
      return;
    }
    try {
      const { node } = resolveExpression(args.expression, symbols);
      const value = await writeNodeValue(node, args.value, monitor);
      response.body = { value, type: typeLabel(node) };
      this.sendResponse(response);
    } catch (err) {
      this.sendErrorResponse(response, 1, (err as Error).message);
    }
  }

  protected override continueRequest(response: DebugProtocol.ContinueResponse, _args: DebugProtocol.ContinueArguments): void {
    this.sendResponse(response);
    // CAN 无法暂停 CPU；保持“已停止”的视图状态，变量面板才能持续读取实时值。
    this.sendStopped('pause');
  }

  protected override nextRequest(response: DebugProtocol.NextResponse, _args: DebugProtocol.NextArguments): void {
    this.sendResponse(response);
  }

  protected override stepInRequest(response: DebugProtocol.StepInResponse, _args: DebugProtocol.StepInArguments): void {
    this.sendResponse(response);
  }

  protected override stepOutRequest(response: DebugProtocol.StepOutResponse, _args: DebugProtocol.StepOutArguments): void {
    this.sendResponse(response);
  }

  protected override pauseRequest(response: DebugProtocol.PauseResponse, _args: DebugProtocol.PauseArguments): void {
    this.sendResponse(response);
    this.sendStopped('pause');
  }

  private startRefreshTimer(): void {
    this.stopRefreshTimer();
    if (this.refreshMs <= 0) {
      // 自动刷新关闭时，启动后补发两次失效事件，避免客户端在会话完全就绪前
      // 把监视表达式判成“不可用”后不再重试。
      for (const delay of [1500, 4000]) {
        const timer = setTimeout(() => {
          if (this.monitor) this.sendEvent(new InvalidatedEvent(['watch'], 1));
        }, delay);
        timer.unref?.();
      }
      return;
    }
    this.refreshTimer = setInterval(() => {
      if (!this.monitor) return;
      this.sendEvent(new InvalidatedEvent(['watch'], 1));
    }, this.refreshMs);
    this.refreshTimer.unref?.();
  }

  /** 手动刷新监视面板：发一次失效事件，让客户端重新求值。 */
  refreshWatchNow(): void {
    if (this.monitor) this.sendEvent(new InvalidatedEvent(['watch'], 1));
  }

  private stopRefreshTimer(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private sendStopped(reason: string): void {
    const event = new StoppedEvent(reason, 1);
    (event.body as DebugProtocol.StoppedEvent['body']).allThreadsStopped = true;
    this.sendEvent(event);
  }

  private refFor(node: VarNode): number {
    const existing = this.pathRefs.get(node.path);
    if (existing) return existing;
    const ref = this.nextRef++;
    this.pathRefs.set(node.path, ref);
    this.refs.set(ref, node);
    return ref;
  }

  protected override async disconnectRequest(
    response: DebugProtocol.DisconnectResponse,
    _args: DebugProtocol.DisconnectArguments
  ): Promise<void> {
    await this.cleanup();
    this.sendResponse(response);
    this.sendEvent(new TerminatedEvent());
  }

  protected override async terminateRequest(
    response: DebugProtocol.TerminateResponse,
    _args: DebugProtocol.TerminateArguments
  ): Promise<void> {
    await this.cleanup();
    this.sendResponse(response);
    this.sendEvent(new TerminatedEvent());
  }

  private async cleanup(): Promise<void> {
    this.stopRefreshTimer();
    const monitor = this.monitor;
    this.monitor = undefined;
    this.launched = false;
    this.deps.registry.setSession(undefined);
    if (monitor) {
      try {
        await monitor.close();
      } catch {
        // ignore
      }
    }
  }

  public override dispose(): void {
    void this.cleanup();
  }

  /** Accessible for tests. */
  getSymbolsForTests(): DwarfSymbols | undefined {
    return this.symbols;
  }
}
