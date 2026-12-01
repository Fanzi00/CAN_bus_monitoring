import * as vscode from 'vscode';
import { MonitorRegistry } from '../monitor/session';
import {
  childrenOf,
  formatNodeValue,
  hasChildren,
  resolveExpression,
  typeLabel,
  unwrapType,
  VarNode
} from '../symbols/value';

interface WatchNode {
  key: string;
  label: string;
  expression: string;
  root: string;
  node?: VarNode;
  error?: string;
  type?: string;
  isRoot: boolean;
}

const STORAGE_KEY = 'canMonitor.watchExpressions';
const MAX_REFRESH = 200;
const MAX_CHANGE_LOG = 1000;

export interface ValueChange {
  seq: number;
  expression: string;
  from: string;
  to: string;
  time: number;
}

export class WatchViewProvider implements vscode.TreeDataProvider<WatchNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<WatchNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private readonly changeEmitter = new vscode.EventEmitter<ValueChange>();
  /** 供 API 使用：任意监视值变化时触发。 */
  readonly onDidChangeValue = this.changeEmitter.event;
  private changeSeq = 0;
  private readonly changeLog: ValueChange[] = [];

  private expressions: string[] = [];
  private roots: WatchNode[] = [];
  private readonly expanded = new Map<string, VarNode>();
  private readonly values = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private busy = false;
  // 输入框打开期间暂停刷新树：部分宿主（Trae）会在树刷新时清空输入内容。
  private inputBusy = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: MonitorRegistry,
    private readonly log: (message: string) => void = () => undefined
  ) {
    const saved = context.workspaceState.get<string[]>(STORAGE_KEY, []);
    this.expressions = Array.isArray(saved) ? saved.slice() : [];
    this.registry.onDidChange(() => this.rebuild());
    this.restartTimer();
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('canMonitor.pollIntervalMs')) this.restartTimer();
      })
    );
  }

  attach(view: vscode.TreeView<WatchNode>): void {
    view.onDidExpandElement((e) => {
      if (e.element.node) {
        this.expanded.set(e.element.key, e.element.node);
        void this.refreshValues();
      }
    });
    view.onDidCollapseElement((e) => this.expanded.delete(e.element.key));
    this.rebuild();
  }

  getTreeItem(element: WatchNode): vscode.TreeItem {
    const collapsible =
      element.node && hasChildren(element.node)
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, collapsible);
    item.id = element.key;
    if (element.error) {
      item.description = element.error;
      item.iconPath = new vscode.ThemeIcon('error');
    } else {
      const valueKey = element.node?.path ?? element.expression;
      const value = this.values.get(valueKey) ?? '';
      const icon = collapsible !== vscode.TreeItemCollapsibleState.None ? 'symbol-struct' : 'symbol-variable';
      item.iconPath = new vscode.ThemeIcon(icon);
      item.description = value ? `= ${value}` : '';
      const addr = element.node?.addr !== undefined ? `0x${element.node.addr.toString(16).toUpperCase()}` : '';
      item.tooltip = [
        element.isRoot ? `表达式: ${element.expression}` : element.node?.path ?? element.label,
        element.type ? `类型: ${element.type}` : '',
        addr ? `地址: ${addr}` : '',
        '只读监视，不修改目标内存'
      ]
        .filter(Boolean)
        .join('\n');
    }
    item.contextValue = 'canVar';
    return item;
  }

  getChildren(element?: WatchNode): WatchNode[] {
    if (!element) return this.roots;
    if (!element.node) return [];
    return childrenOf(element.node).map((child) => ({
      key: `${element.root}::${child.path}`,
      label: child.name,
      expression: child.path,
      root: element.root,
      node: child,
      type: typeLabel(child),
      isRoot: false
    }));
  }

  rebuild(): void {
    const symbols = this.registry.session?.symbols;
    this.roots = this.expressions.map((expression) => {
      if (!symbols) {
        return {
          key: `root:${expression}`,
          label: expression,
          expression,
          root: expression,
          error: '未连接',
          isRoot: true
        };
      }
      try {
        const { node } = resolveExpression(expression, symbols);
        return {
          key: `root:${expression}`,
          label: expression,
          expression,
          root: expression,
          node,
          type: typeLabel(node),
          isRoot: true
        };
      } catch (err) {
        return {
          key: `root:${expression}`,
          label: expression,
          expression,
          root: expression,
          error: (err as Error).message,
          isRoot: true
        };
      }
    });
    this.changed.fire(undefined);
    void this.refreshValues();
  }

  async refreshValues(): Promise<void> {
    if (this.busy) return;
    const session = this.registry.session;
    if (!session) return;
    this.busy = true;
    try {
      const targets = new Map<string, VarNode>();
      const add = (node: VarNode, withChildren: boolean): void => {
        if (node.addr !== undefined) targets.set(node.path, node);
        if (!withChildren) return;
        for (const child of childrenOf(node)) {
          if (child.addr !== undefined) targets.set(child.path, child);
        }
      };
      for (const root of this.roots) if (root.node) add(root.node, false);
      for (const node of this.expanded.values()) add(node, true);
      const table: Array<{ addr: number; len: number }> = [];
      const pushChunks = (addr: number, size: number): void => {
        for (let offset = 0; offset < size; offset += 2) {
          table.push({ addr: addr + offset, len: Math.min(2, size - offset) });
        }
      };
      // 数组根节点的字符串预览也走快照表，避免每个周期再发 READ。
      const previewBytes = (node: VarNode): number => {
        const type = unwrapType(node.type);
        if (type.kind !== 'array' || type.counts.length !== 1 || type.elem.size !== 1) return 0;
        return Math.min(type.counts[0], 48);
      };
      for (const node of targets.values()) {
        if (node.addr === undefined) continue;
        const preview = previewBytes(node);
        if (hasChildren(node)) {
          if (preview > 0) pushChunks(node.addr, preview);
          continue;
        }
        const size = node.type.size || 0;
        if (size !== 1 && size !== 2 && size !== 4) continue;
        pushChunks(node.addr, size);
      }
      session.syncSnapshotEntries(table);
      const list = Array.from(targets.values()).slice(0, MAX_REFRESH);
      let changed = false;
      await Promise.all(
        list.map(async (node) => {
          const text = await formatNodeValue(node, session);
          const previous = this.values.get(node.path);
          if (previous !== text) {
            this.values.set(node.path, text);
            changed = true;
            if (previous !== undefined) this.recordChange(node.path, previous, text);
          }
        })
      );
      if (changed && !this.inputBusy) this.changed.fire(undefined);
    } finally {
      this.busy = false;
    }
  }

  async addWatch(): Promise<void> {
    const session = this.registry.session;
    let value: string | undefined;
    this.inputBusy = true;
    try {
      value = await vscode.window.showInputBox({
        title: '添加 CAN 监控变量',
        prompt: session ? '例如 gSysInfo[0].vBps 或 gBDParam[1].vRsv' : '尚未连接目标；仍可先保存表达式',
        placeHolder: 'gSysInfo[0].vBps',
        ignoreFocusOut: true
      });
    } finally {
      this.inputBusy = false;
    }
    if (!value) {
      this.log('添加监视变量：输入为空或已取消');
      return;
    }
    const expression = value.trim();
    if (!expression || this.expressions.includes(expression)) return;
    if (session) {
      try {
        resolveExpression(expression, session.symbols);
      } catch (err) {
        vscode.window.showWarningMessage(`表达式暂不可用: ${(err as Error).message}`);
      }
    }
    this.expressions.push(expression);
    // 先刷新列表再持久化，避免工作区状态写入失败时界面看不到新变量。
    this.rebuild();
    this.log(`已添加监视变量: ${expression}`);
    await this.save();
  }

  async removeWatch(node?: WatchNode): Promise<void> {
    if (!node) return;
    const expression = node.isRoot ? node.expression : node.expression.split(/[.\[]/)[0];
    this.expressions = this.expressions.filter((e) => e !== expression);
    this.values.clear();
    this.expanded.clear();
    await this.save();
    this.rebuild();
  }

  async clear(): Promise<void> {
    if (!this.expressions.length) return;
    const ok = await vscode.window.showWarningMessage('清空全部监控变量？', { modal: true }, '清空');
    if (ok !== '清空') return;
    this.expressions = [];
    this.values.clear();
    this.expanded.clear();
    await this.save();
    this.rebuild();
  }

  /** 当前监视表达式列表（供 API 使用）。 */
  get watchExpressions(): string[] {
    return this.expressions.slice();
  }

  /** 整体替换监视列表，供 API/AI 批量设置。 */
  async setExpressions(list: string[]): Promise<void> {
    const next = Array.from(new Set(list.map((item) => item.trim()).filter(Boolean)));
    this.expressions = next;
    this.values.clear();
    this.expanded.clear();
    this.rebuild();
    await this.save();
    this.log(`监视列表已更新: ${next.join(', ') || '(空)'}`);
  }

  /** 根表达式的当前值快照（供 API 使用）。 */
  currentValues(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const root of this.roots) {
      if (!root.node) continue;
      const value = this.values.get(root.node.path);
      if (value !== undefined) out[root.expression] = value;
    }
    return out;
  }

  get changeSequence(): number {
    return this.changeSeq;
  }

  changesSince(seq: number): ValueChange[] {
    return this.changeLog.filter((change) => change.seq > seq);
  }

  /** 长轮询等待新的变化；timeoutMs 内无变化则返回空数组。 */
  waitForChanges(since: number, timeoutMs: number): Promise<ValueChange[]> {
    const immediate = this.changesSince(since);
    if (immediate.length || timeoutMs <= 0) return Promise.resolve(immediate);
    return new Promise<ValueChange[]>((resolve) => {
      let done = false;
      let quiet: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (quiet) clearTimeout(quiet);
        if (timer) clearTimeout(timer);
        sub.dispose();
        resolve(this.changesSince(since));
      };
      const sub = this.onDidChangeValue(() => {
        if (done) return;
        if (quiet) clearTimeout(quiet);
        quiet = setTimeout(finish, 50);
      });
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
    });
  }

  private recordChange(expression: string, from: string, to: string): void {
    const change: ValueChange = { seq: ++this.changeSeq, expression, from, to, time: Date.now() };
    this.changeLog.push(change);
    if (this.changeLog.length > MAX_CHANGE_LOG) this.changeLog.splice(0, this.changeLog.length - MAX_CHANGE_LOG);
    this.changeEmitter.fire(change);
  }

  private async save(): Promise<void> {
    await this.context.workspaceState.update(STORAGE_KEY, this.expressions);
  }

  private restartTimer(): void {
    if (this.timer) clearInterval(this.timer);
    const poll = Math.max(200, vscode.workspace.getConfiguration('canMonitor').get<number>('pollIntervalMs', 200));
    // 数值基本都命中缓存（快照/TTL），界面刷新比采样周期更快，操作感更接近 Keil。
    this.timer = setInterval(() => void this.refreshValues(), Math.max(100, Math.floor(poll / 2)));
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.changeEmitter.dispose();
    this.changed.dispose();
  }
}
