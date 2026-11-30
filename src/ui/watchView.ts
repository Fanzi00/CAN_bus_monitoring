import * as vscode from 'vscode';
import { MonitorRegistry } from '../monitor/session';
import {
  childrenOf,
  formatNodeValue,
  hasChildren,
  resolveExpression,
  typeLabel,
  VarNode,
  writeNodeValue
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

export class WatchViewProvider implements vscode.TreeDataProvider<WatchNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<WatchNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private expressions: string[] = [];
  private roots: WatchNode[] = [];
  private readonly expanded = new Map<string, VarNode>();
  private readonly values = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: MonitorRegistry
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
      item.description = this.values.get(element.node?.path ?? element.expression) ?? '';
      item.iconPath = new vscode.ThemeIcon(collapsible !== vscode.TreeItemCollapsibleState.None ? 'symbol-struct' : 'symbol-variable');
      const addr = element.node?.addr !== undefined ? `0x${element.node.addr.toString(16).toUpperCase()}` : '';
      item.tooltip = [
        element.isRoot ? `表达式: ${element.expression}` : element.node?.path ?? element.label,
        element.type ? `类型: ${element.type}` : '',
        addr ? `地址: ${addr}` : '',
        '右键可修改数值'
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
      for (const node of targets.values()) {
        if (node.addr === undefined || hasChildren(node)) continue;
        const size = node.type.size || 0;
        if (size !== 1 && size !== 2 && size !== 4) continue;
        for (let offset = 0; offset < size; offset += 2) {
          table.push({ addr: node.addr + offset, len: Math.min(2, size - offset) });
        }
      }
      session.syncSnapshotEntries(table);
      const list = Array.from(targets.values()).slice(0, MAX_REFRESH);
      await Promise.all(
        list.map(async (node) => {
          this.values.set(node.path, await formatNodeValue(node, session));
        })
      );
      this.changed.fire(undefined);
    } finally {
      this.busy = false;
    }
  }

  async addWatch(): Promise<void> {
    const session = this.registry.session;
    const value = await vscode.window.showInputBox({
      title: '添加 CAN 监控变量',
      prompt: session ? '例如 gSysInfo[0].vBps 或 gBDParam[1].vRsv' : '尚未连接目标；仍可先保存表达式',
      placeHolder: 'gSysInfo[0].vBps',
      ignoreFocusOut: true
    });
    if (!value) return;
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
    await this.save();
    this.rebuild();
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

  async setValue(node?: WatchNode): Promise<void> {
    const session = this.registry.session;
    if (!session) {
      vscode.window.showWarningMessage('请先启动 CAN 变量监控调试。');
      return;
    }
    const target = node?.node;
    if (!node || !target || target.addr === undefined) return;
    const current = this.values.get(target.path) ?? '';
    const input = await vscode.window.showInputBox({
      title: `修改 ${target.path}`,
      prompt: `类型 ${typeLabel(target)}，支持十进制 / 0x 十六进制${target.bitSize ? '（位域）' : ''}`,
      value: current.replace(/^.*?\((-?\d+)\)$/, '$1'),
      ignoreFocusOut: true
    });
    if (input === undefined) return;
    try {
      const value = await writeNodeValue(target, input, session);
      this.values.set(target.path, value);
      this.changed.fire(undefined);
      vscode.window.setStatusBarMessage(`已写入 ${target.path} = ${value}`, 2500);
    } catch (err) {
      vscode.window.showErrorMessage(`写入失败: ${(err as Error).message}`);
    }
  }

  private async save(): Promise<void> {
    await this.context.workspaceState.update(STORAGE_KEY, this.expressions);
  }

  private restartTimer(): void {
    if (this.timer) clearInterval(this.timer);
    const interval = Math.max(100, vscode.workspace.getConfiguration('canMonitor').get<number>('pollIntervalMs', 200));
    this.timer = setInterval(() => void this.refreshValues(), interval);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.changed.dispose();
  }
}
