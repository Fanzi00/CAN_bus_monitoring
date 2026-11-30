import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MonitorRegistry } from '../src/monitor/session';
import { CanDebugSession } from '../src/dap/adapter';

const AXF = process.env.QI_AXF || 'D:\\Desktop\\test\\qi_spj\\FLASH\\MC_LCD - 7Control_V.axf';

interface DapMessage {
  type: string;
  seq?: number;
  request_seq?: number;
  event?: string;
  command?: string;
  success?: boolean;
  message?: string;
  body?: any;
}

class DapClient {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (m: DapMessage) => void; reject: (e: Error) => void }>();
  readonly events: DapMessage[] = [];

  constructor(private readonly session: CanDebugSession) {
    session.onDidSendMessage((message) => this.onMessage(message as DapMessage));
  }

  private onMessage(message: DapMessage): void {
    if (message.type === 'response' && typeof message.request_seq === 'number') {
      const waiter = this.pending.get(message.request_seq);
      if (waiter) {
        this.pending.delete(message.request_seq);
        waiter.resolve(message);
      }
    } else {
      this.events.push(message);
    }
  }

  send(command: string, args?: unknown): Promise<DapMessage> {
    const seq = ++this.seq;
    const promise = new Promise<DapMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`DAP request timeout: ${command}`));
      }, 20000);
      this.pending.set(seq, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
    });
    this.session.handleMessage({ seq, type: 'request', command, arguments: args } as never);
    return promise;
  }
}

describe('CAN debug adapter (DAP messages)', () => {
  it('launches against the mock agent and serves variables', async () => {
    const memFile = path.join(os.tmpdir(), `can-monitor-dap-${Date.now()}.json`);
    fs.writeFileSync(
      memFile,
      JSON.stringify({
        '0x2007edcc': [0x02, 0x00, 0x00, 0x00, 0xfa, 0x00],
        '0x2007edd0': 250
      })
    );
    const registry = new MonitorRegistry();
    const session = new CanDebugSession({ registry, log: () => undefined });
    const client = new DapClient(session);

    try {
      const init = await client.send('initialize', {
        clientID: 'vitest',
        adapterID: 'can-monitor',
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: 'path'
      });
      expect(init.success).toBe(true);
      expect(init.body.supportsSetVariable).toBe(true);

      const launch = await client.send('launch', {
        elf: AXF,
        adapter: 'mock',
        mockMemoryFile: memFile,
        timeoutMs: 500,
        pollIntervalMs: 50
      });
      expect(launch.success).toBe(true);

      const configurationDone = await client.send('configurationDone');
      expect(configurationDone.success).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.events.some((e) => e.event === 'stopped')).toBe(true);

      const threads = await client.send('threads');
      expect(threads.body.threads).toHaveLength(1);

      const stack = await client.send('stackTrace', { threadId: 1 });
      expect(stack.body.stackFrames).toHaveLength(1);

      const scopes = await client.send('scopes', { frameId: 1 });
      expect(scopes.body.scopes[0].name).toContain('全局');
      const globalsRef = scopes.body.scopes[0].variablesReference;

      const vars = await client.send('variables', { variablesReference: globalsRef });
      expect(vars.success).toBe(true);
      const g = (vars.body.variables as any[]).find((v) => v.name === 'gSysInfo');
      expect(g).toBeTruthy();

      const evaluated = await client.send('evaluate', { expression: 'gSysInfo[0].vBps', frameId: 1 });
      expect(evaluated.success).toBe(true);
      expect(evaluated.body.type).toContain('unsigned');

      const keyEval = await client.send('evaluate', { expression: 'key', frameId: 1 });
      expect(keyEval.success).toBe(true);

      const assigned = await client.send('evaluate', {
        expression: 'gSysInfo[0].vBps = 123',
        frameId: 1
      });
      expect(assigned.success).toBe(true);
      expect(assigned.body.result).toContain('123');

      const readBack = await client.send('evaluate', { expression: 'gSysInfo[0].vBps', frameId: 1 });
      expect(readBack.body.result).toContain('123');

      const disconnect = await client.send('disconnect');
      expect(disconnect.success).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.events.some((e) => e.event === 'terminated')).toBe(true);
    } finally {
      session.dispose();
      fs.unlinkSync(memFile);
    }
  });
});
