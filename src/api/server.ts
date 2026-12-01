import * as http from 'http';
import * as vscode from 'vscode';
import { MonitorRegistry } from '../monitor/session';
import { formatNodeValue, resolveExpression } from '../symbols/value';
import { WatchViewProvider } from '../ui/watchView';

export interface ApiDeps {
  registry: MonitorRegistry;
  watch: WatchViewProvider;
  log: (message: string) => void;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
}

export interface ReadResult {
  ok: boolean;
  values: Record<string, string>;
  errors: Record<string, string>;
}

const MAX_BODY = 1024 * 1024;

/** 读取任意表达式（不要求已在监视列表中）。 */
export async function readValues(registry: MonitorRegistry, expressions: string[]): Promise<ReadResult> {
  const session = registry.session;
  const values: Record<string, string> = {};
  const errors: Record<string, string> = {};
  if (!session) {
    return { ok: false, values, errors: { '*': '未连接目标，请先连接（POST /api/connect）' } };
  }
  await Promise.all(
    expressions.map(async (expression) => {
      try {
        const { node } = resolveExpression(expression, session.symbols);
        values[expression] = await formatNodeValue(node, session);
      } catch (err) {
        errors[expression] = (err as Error).message;
      }
    })
  );
  return { ok: Object.keys(errors).length === 0, values, errors };
}

export function statusOf(registry: MonitorRegistry, watch: WatchViewProvider): Record<string, unknown> {
  return {
    ok: true,
    connected: !!registry.session,
    expressions: watch.watchExpressions,
    values: watch.currentValues(),
    seq: watch.changeSequence,
    snapshotActive: registry.session?.snapshotActive ?? false
  };
}

/**
 * 启动本地 HTTP API，供 AI 或脚本读取变量。
 * 需要用户显式打开 canMonitor.apiEnabled；只监听 127.0.0.1，不对外网开放。
 */
export function startApiServer(deps: ApiDeps): vscode.Disposable | undefined {
  const config = vscode.workspace.getConfiguration('canMonitor');
  if (!config.get<boolean>('apiEnabled', false)) {
    deps.log('本地 API 未启用：设置 canMonitor.apiEnabled 为 true 并重启窗口后生效');
    return undefined;
  }
  const port = Math.max(1, Math.floor(config.get<number>('apiPort', 8760)));
  const server = http.createServer((req, res) => {
    handleRequest(req, res, deps).catch((err) => {
      sendJson(res, 500, { ok: false, error: (err as Error).message });
    });
  });
  server.on('listening', () => deps.log(`本地 API 已启动: http://127.0.0.1:${port}/ （GET 查看用法）`));
  server.on('error', (err) => deps.log(`本地 API 启动失败（端口 ${port}）: ${err.message}`));
  server.listen(port, '127.0.0.1');
  return { dispose: () => server.close() };
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, deps: ApiDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = (req.method ?? 'GET').toUpperCase();

  if (path === '/' || path === '/api') {
    sendJson(res, 200, help());
    return;
  }
  if (path === '/api/status') {
    sendJson(res, 200, statusOf(deps.registry, deps.watch));
    return;
  }
  if (path === '/api/connect' && method === 'POST') {
    await deps.connect();
    sendJson(res, 200, statusOf(deps.registry, deps.watch));
    return;
  }
  if (path === '/api/disconnect' && method === 'POST') {
    await deps.disconnect();
    sendJson(res, 200, statusOf(deps.registry, deps.watch));
    return;
  }
  if (path === '/api/read') {
    const expressions = await collectExpressions(req, url);
    if (!expressions.length) {
      sendJson(res, 400, { ok: false, error: '缺少 expr 参数，例如 /api/read?expr=gSysInfo[0].vBps' });
      return;
    }
    sendJson(res, 200, await readValues(deps.registry, expressions));
    return;
  }
  if (path === '/api/watch' && method === 'GET') {
    sendJson(res, 200, watchState(deps));
    return;
  }
  if (path === '/api/watch' && method === 'POST') {
    await deps.watch.setExpressions(await collectExpressions(req, url));
    sendJson(res, 200, watchState(deps));
    return;
  }
  if (path === '/api/watch/add' && method === 'POST') {
    const add = await collectExpressions(req, url);
    await deps.watch.setExpressions([...deps.watch.watchExpressions, ...add]);
    sendJson(res, 200, watchState(deps));
    return;
  }
  if (path === '/api/watch/remove' && method === 'POST') {
    const drop = new Set(await collectExpressions(req, url));
    await deps.watch.setExpressions(deps.watch.watchExpressions.filter((item) => !drop.has(item)));
    sendJson(res, 200, watchState(deps));
    return;
  }
  if (path === '/api/changes') {
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const timeoutMs = clamp(Number(url.searchParams.get('timeoutMs') ?? 20000) || 0, 0, 60000);
    const changes = await deps.watch.waitForChanges(since, timeoutMs);
    sendJson(res, 200, { ok: true, seq: deps.watch.changeSequence, changes });
    return;
  }

  sendJson(res, 404, { ok: false, error: `未知接口 ${method} ${path}，GET / 查看用法` });
}

function watchState(deps: ApiDeps): Record<string, unknown> {
  return {
    ok: true,
    expressions: deps.watch.watchExpressions,
    values: deps.watch.currentValues(),
    seq: deps.watch.changeSequence
  };
}

function help(): Record<string, unknown> {
  return {
    ok: true,
    hint: '基址 http://127.0.0.1:<canMonitor.apiPort，默认 8760>',
    endpoints: {
      'GET /api/status': '连接状态、监视列表、当前值、变更序号',
      'POST /api/connect': '连接目标（使用当前工程 AXF）',
      'POST /api/disconnect': '断开目标',
      'GET /api/read?expr=a&expr=b': '读取任意表达式（返回值字符串）',
      'POST /api/read {"expressions":["a","b"]}': '批量读取任意表达式',
      'GET /api/watch': '查看监视列表与当前值',
      'POST /api/watch {"expressions":["a"]}': '整体替换监视列表',
      'POST /api/watch/add {"expressions":["a"]}': '追加监视项',
      'POST /api/watch/remove {"expressions":["a"]}': '移除监视项',
      'GET /api/changes?since=0&timeoutMs=20000': '长轮询：等待监视值变化，返回 seq 大于 since 的变更'
    }
  };
}

async function collectExpressions(req: http.IncomingMessage, url: URL): Promise<string[]> {
  const list: string[] = [];
  for (const item of url.searchParams.getAll('expr')) list.push(...item.split(','));
  const all = url.searchParams.get('expressions');
  if (all) list.push(...all.split(','));
  if ((req.method ?? 'GET').toUpperCase() === 'POST') {
    const body = (await readBody(req)) as { expressions?: unknown; expr?: unknown };
    const raw = body.expressions ?? body.expr;
    if (Array.isArray(raw)) list.push(...raw.map(String));
    else if (typeof raw === 'string') list.push(...raw.split(','));
  }
  return Array.from(new Set(list.map((item) => item.trim()).filter(Boolean)));
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
