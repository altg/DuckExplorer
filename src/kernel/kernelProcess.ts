import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { memoryLabel, memoryLines } from './memory';
import { KernelInfo, MemoryInfo, OutputUpdate } from './protocol';
import { reportStartupFailure, resolvePython } from './pythonEnv';

const STARTUP_TIMEOUT_MS = 60_000;
// The memory indicator: asked again this long after a request settles, and this often while a cell runs.
const MEMORY_SETTLE_MS = 300;
const MEMORY_BUSY_MS = 2_000;
// Requests after which memory can't have changed (and memoryInfo itself, which would loop).
const MEMORY_QUIET = new Set(['memoryInfo', 'interrupt', 'configure', 'shutdown']);

interface Pending {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export class KernelRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/**
 * The Python sidecar (`python -m duckexplorer_kernel`) and the line-delimited JSON protocol to it.
 * The kernel starts on first use and again on the next request after a crash or restart.
 */
export class KernelClient implements vscode.Disposable {
  private proc: ChildProcess | undefined;
  private starting: Promise<KernelInfo> | undefined;
  private info: KernelInfo | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** Listeners for the outputs of running cells, by stream token. */
  private readonly streams = new Map<number, (update: OutputUpdate) => void>();
  private nextStream = 1;
  private busyCount = 0;
  private disposed = false;
  private failed = false;
  private readonly statusItem = vscode.window.createStatusBarItem('duckexplorer.kernel', vscode.StatusBarAlignment.Left, 50);
  private readonly startedEmitter = new vscode.EventEmitter<KernelInfo>();
  private memory: MemoryInfo | undefined;
  private memoryAsked = false;
  private memorySoon: NodeJS.Timeout | undefined;
  private memoryWhileBusy: NodeJS.Timeout | undefined;
  /** Fires after each (re)start, once the kernel is ready; listeners restore attached databases. */
  readonly onDidStart = this.startedEmitter.event;

  constructor(
    private readonly extensionPath: string,
    private readonly log: vscode.LogOutputChannel,
    private readonly configure: () => Record<string, unknown>,
  ) {
    this.statusItem.name = 'DuckExplorer Kernel';
    this.statusItem.command = 'duckexplorer.showLog';
    this.updateStatus();
  }

  get isRunning(): boolean {
    return this.proc !== undefined && this.info !== undefined;
  }

  get kernelInfo(): KernelInfo | undefined {
    return this.info;
  }

  /** The last start failed (and was reported); background features shouldn't retry it on their own. */
  get startFailed(): boolean {
    return this.failed;
  }

  ensureStarted(): Promise<KernelInfo> {
    if (this.disposed) {
      return Promise.reject(new Error('DuckExplorer kernel is disposed'));
    }
    if (this.info && this.proc) {
      return Promise.resolve(this.info);
    }
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    return this.starting;
  }

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.ensureStarted();
    return this.send<T>(method, params);
  }

  /**
   * Like request(), but marks the kernel busy in the status bar while it runs. With `onOutput`, a cell's
   * outputs come to it while the cell runs (all of them before the reply), rather than in the reply.
   */
  async execute<T>(method: string, params: Record<string, unknown>, onOutput?: (update: OutputUpdate) => void): Promise<T> {
    await this.ensureStarted();
    if (this.busyCount++ === 0) {
      this.memoryWhileBusy = setInterval(() => void this.refreshMemory(), MEMORY_BUSY_MS);
    }
    this.updateStatus();
    const stream = onOutput ? this.nextStream++ : undefined;
    if (stream !== undefined) this.streams.set(stream, onOutput!);
    try {
      return await this.send<T>(method, stream === undefined ? params : { ...params, stream });
    } finally {
      if (stream !== undefined) this.streams.delete(stream);
      if (--this.busyCount === 0) {
        clearInterval(this.memoryWhileBusy);
        this.memoryWhileBusy = undefined;
      }
      this.updateStatus();
    }
  }

  /** Interrupts the running cell, if any. Never starts the kernel. */
  async interrupt(): Promise<void> {
    if (this.isRunning) {
      await this.send('interrupt', {}).catch(() => undefined);
    }
  }

  /** Drops the results the kernel keeps for grids, to give their memory back; how many it dropped. Never starts the kernel. */
  async clearResults(): Promise<number> {
    if (!this.isRunning) {
      return 0;
    }
    const { dropped } = await this.send<{ dropped: number }>('clearResults', {});
    await this.refreshMemory();
    return dropped;
  }

  /** Asks the kernel how much memory it uses, for the status bar. */
  async refreshMemory(): Promise<void> {
    if (!this.isRunning || this.memoryAsked) {
      return;
    }
    this.memoryAsked = true;
    try {
      this.memory = await this.send<MemoryInfo>('memoryInfo', {});
      this.updateStatus();
    } catch {
      // A stopped kernel: the status bar goes without.
    } finally {
      this.memoryAsked = false;
    }
  }

  /** Sends settings and theme to a running kernel; a kernel that starts later gets them on startup. */
  async reconfigure(): Promise<void> {
    if (this.isRunning) {
      await this.send('configure', this.configure()).catch((err) => this.log.warn(`configure failed: ${err}`));
    }
  }

  async restart(): Promise<KernelInfo> {
    const starting = this.starting;
    this.stop();
    // A start that was in progress fails once its process is stopped; start afresh after it.
    await starting?.catch(() => undefined);
    return this.ensureStarted();
  }

  stop(): void {
    void this.stopAndWait(2_000);
  }

  /**
   * For deactivate(): stops the kernel and resolves once its process has gone, killing it if it hasn't
   * exited by itself within `ms`. A timer started in stop() would never fire once the extension host
   * exits, so here the extension host waits for it.
   */
  shutdown(ms = 1_500): Promise<void> {
    return this.stopAndWait(ms);
  }

  private stopAndWait(ms: number): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.info = undefined;
    this.memory = undefined;
    let exited: Promise<void> = Promise.resolve();
    if (proc) {
      exited = new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          proc.kill();
          resolve();
        }, ms);
        timer.unref();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      try {
        proc.stdin?.end(JSON.stringify({ id: 0, method: 'shutdown' }) + '\n');
      } catch {
        // already gone
      }
    }
    this.rejectAll(new Error('Kernel was restarted'));
    this.updateStatus();
    return exited;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    clearTimeout(this.memorySoon);
    clearInterval(this.memoryWhileBusy);
    this.statusItem.dispose();
    this.startedEmitter.dispose();
  }

  private async start(): Promise<KernelInfo> {
    const python = await resolvePython(this.log);
    const pythonDir = path.join(this.extensionPath, 'python');
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
    const env = {
      ...process.env,
      PYTHONPATH: [pythonDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      // The kernel exits when this process (the extension host) has gone, even if its stdin never closes.
      DUCKEXPLORER_PARENT_PID: String(process.pid),
    };
    this.log.info(`Starting kernel: ${python} -m duckexplorer_kernel (cwd ${cwd})`);
    this.statusItem.text = '$(loading~spin) DuckDB';
    this.statusItem.tooltip = `Starting the DuckExplorer kernel with ${python}`;
    this.statusItem.show();

    const proc = spawn(python, ['-m', 'duckexplorer_kernel'], { cwd, env, windowsHide: true });
    this.proc = proc;
    let stderrTail = '';

    const ready = new Promise<KernelInfo>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The kernel did not start within 60 s')), STARTUP_TIMEOUT_MS);
      let buffer = '';
      proc.stdout!.setEncoding('utf8');
      proc.stdout!.on('data', (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) {
            continue;
          }
          let message: any;
          try {
            message = JSON.parse(line);
          } catch {
            this.log.warn(`Unparseable kernel message: ${line.slice(0, 200)}`);
            continue;
          }
          if (message.method === 'ready') {
            clearTimeout(timer);
            resolve(message.params as KernelInfo);
          } else if (message.method === 'output') {
            this.streams.get(message.params?.stream)?.(message.params as OutputUpdate);
          } else if (message.id !== undefined) {
            this.settle(message);
          }
        }
      });
      proc.stderr!.setEncoding('utf8');
      proc.stderr!.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8_000);
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) {
            this.log.info(`[kernel] ${line}`);
          }
        }
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`The kernel exited during startup (code ${code ?? signal})`));
        if (this.proc === proc) {
          this.log.warn(`Kernel exited (code ${code ?? signal})`);
          this.proc = undefined;
          this.info = undefined;
          this.memory = undefined;
          this.rejectAll(new Error('The DuckExplorer kernel stopped. Run the cell again to restart it.'));
          this.updateStatus();
        }
      });
    });

    try {
      const info = await ready;
      if (this.proc !== proc) {
        throw new Error('Kernel was restarted');
      }
      this.info = info;
      this.failed = false;
      this.log.info(
        `Kernel ready: Python ${info.python}, duckdb ${info.duckdb}, pyarrow ${info.pyarrow}, ` +
          `pandas ${info.pandas ?? '-'}, matplotlib ${info.matplotlib ?? '-'}, plotly ${info.plotly ?? '-'}, altair ${info.altair ?? '-'}`,
      );
      await this.send('configure', this.configure());
      this.updateStatus();
      void this.refreshMemory();
      this.startedEmitter.fire(info);
      return info;
    } catch (err) {
      if (this.proc !== proc) {
        throw err; // stopped or restarted while starting: nothing to report
      }
      this.proc = undefined;
      this.failed = true;
      proc.kill();
      this.updateStatus();
      this.log.error(`Kernel failed to start: ${String(err)}`);
      void reportStartupFailure(python, stderrTail || String(err));
      throw err;
    }
  }

  private send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const proc = this.proc;
    if (!proc?.stdin) {
      return Promise.reject(new Error('The DuckExplorer kernel is not running'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      proc.stdin!.write(JSON.stringify({ id, method, params }) + '\n', (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private settle(message: { id: number; result?: unknown; error?: { code: string; message: string; traceback?: string } }): void {
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    if (!MEMORY_QUIET.has(pending.method) && !this.memorySoon) {
      this.memorySoon = setTimeout(() => {
        this.memorySoon = undefined;
        void this.refreshMemory();
      }, MEMORY_SETTLE_MS);
    }
    if (message.error) {
      if (message.error.traceback) {
        this.log.error(`${pending.method} failed:\n${message.error.traceback}`);
      }
      pending.reject(new KernelRequestError(message.error.message, message.error.code));
    } else {
      pending.resolve(message.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(err);
    }
    this.pending.clear();
  }

  private updateStatus(): void {
    if (this.disposed) {
      return;
    }
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = { enabledCommands: ['duckexplorer.freeResultMemory', 'duckexplorer.showLog', 'duckexplorer.openSettings'] };
    const links = ['[$(output) Show log](command:duckexplorer.showLog)', '[$(gear) Settings](command:duckexplorer.openSettings)'];
    if (!this.proc) {
      this.statusItem.text = '$(database) DuckDB';
      tooltip.appendMarkdown('**DuckExplorer kernel**: not running (starts when needed)');
    } else if (!this.info) {
      return; // start() shows the starting state
    } else {
      const busy = this.busyCount > 0;
      const memory = this.memory ? ` · ${memoryLabel(this.memory)}` : '';
      this.statusItem.text = `${busy ? '$(sync~spin)' : '$(database)'} DuckDB ${this.info.duckdb}${memory}`;
      tooltip.appendMarkdown(`**DuckExplorer kernel**: ${busy ? 'running a cell' : 'idle'}  \n`);
      tooltip.appendText(`Python ${this.info.python} (${this.info.executable})`);
      if (this.memory) {
        tooltip.appendMarkdown(`\n\n${memoryLines(this.memory).join('  \n')}`);
        links.unshift('[$(trash) Free result memory](command:duckexplorer.freeResultMemory)');
      }
    }
    tooltip.appendMarkdown(`\n\n${links.join(' · ')}`);
    this.statusItem.tooltip = tooltip;
    this.statusItem.show();
  }
}
