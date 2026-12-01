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
/** 数值变化后保持高亮的时长（毫秒）。 */
const FLASH_MS = 600;

export class WatchViewProvider implements vscode.TreeDataProvider<WatchNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<WatchNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private expressions: string[] = [];
  private roots: WatchNode[] = [];
  private readonly expanded = new Map<string, VarNode>();
  private readonly values = new Map<string, string>();
  private readonly changedAt = new Map<string, number>();
  private flashTimer?: NodeJS.Timeout;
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
      const flashing = element.node !== undefined && Date.now() - (this.changedAt.get(valueKey) ?? 0) < FLASH_MS;
      if (flashing) {
        // 整行高亮：把数值并入标签并高亮全部文字，图标保持原样。
        const text = value ? `${element.label} = ${value}` : element.label;
        item.label = { label: text, highlights: [[0, text.length]] };
        item.description = '';
      } else {
        item.description = value;
      }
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
            // 首次取得值不算变化，避免连接后整列表闪一遍。
            if (previous !== undefined) this.changedAt.set(node.path, Date.now());
          }
        })
      );
      if (changed && !this.inputBusy) this.changed.fire(undefined);
      if (changed) this.scheduleFlashEnd();
      const now = Date.now();
      for (const [key, at] of this.changedAt) {
        if (now - at >= FLASH_MS) this.changedAt.delete(key);
      }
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
    this.changedAt.clear();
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
    this.changedAt.clear();
    this.expanded.clear();
    await this.save();
    this.rebuild();
  }

  private async save(): Promise<void> {
    await this.context.workspaceState.update(STORAGE_KEY, this.expressions);
  }

  /** 高亮到期后重绘一次，把已经恢复正常的行还原。 */
  private scheduleFlashEnd(): void {
    if (this.flashTimer) return;
    this.flashTimer = setTimeout(() => {
      this.flashTimer = undefined;
      if (!this.inputBusy) this.changed.fire(undefined);
    }, FLASH_MS + 60);
    this.flashTimer.unref?.();
  }

  private restartTimer(): void {
    if (this.timer) clearInterval(this.timer);
    const poll = Math.max(200, vscode.workspace.getConfiguration('canMonitor').get<number>('pollIntervalMs', 200));
    // 数值基本都命中缓存（快照/TTL），界面刷新比采样周期更快，操作感更接近 Keil。
    this.timer = setInterval(() => void this.refreshValues(), Math.max(100, Math.floor(poll / 2)));
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.changed.dispose();
  }
}
