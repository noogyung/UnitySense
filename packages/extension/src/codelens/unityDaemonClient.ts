import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import type * as vscode from 'vscode';
import type { MessageConnection } from 'vscode-jsonrpc';
import type {
  AssetUsageLocation,
  DaemonIndexStatus,
  SerializedFieldValueEntry,
} from '../contracts/index.ts';
import {
  createConnectionTransport,
  createGracefulChildTransport,
  createPassThroughPair,
  DAEMON_MAX_STDERR_BYTES,
  isMethodNotFoundError,
  resolveDaemonDllPath,
  spawnDaemonChildProcess,
  type DaemonClientTransport,
} from './daemonProcessHelper.ts';

export type { DaemonClientTransport } from './daemonProcessHelper.ts';

export interface DaemonIndexReadyEvent {
  state?: string;
  indexedAssets?: number;
}

export interface UnityDaemonClientOptions {
  projectRoot: string;
  extensionPath: string;
  cacheDir?: string;
  transportFactory?: () => DaemonClientTransport;
  onIndexReady?: (event: DaemonIndexReadyEvent) => void;
}

const DAEMON_REQUEST_TIMEOUT_MS = 15_000;
const DAEMON_REBUILD_TIMEOUT_MS = 60_000;
const DAEMON_RETRY_COOLDOWN_MS = 5_000;

export class UnityDaemonClient implements vscode.Disposable {
  private readonly projectRoot: string;
  private readonly extensionPath: string;
  private readonly cacheDir: string;
  private readonly transportFactory?: () => DaemonClientTransport;
  private readonly onIndexReady?: (event: DaemonIndexReadyEvent) => void;

  private transport: DaemonClientTransport | null = null;
  private childProcess: ChildProcess | null = null;
  private connection: MessageConnection | null = null;
  private startPromise: Promise<void> | null = null;
  private shadowDaemonDir: string | null = null;
  private disposed = false;
  private lastFailureAt = 0;
  private consecutiveFailures = 0;
  private consecutiveTimeouts = 0;
  private stderrChunks: string[] = [];
  private stderrBytes = 0;

  constructor(options: UnityDaemonClientOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.extensionPath = path.resolve(options.extensionPath);
    this.cacheDir = path.resolve(
      options.cacheDir ?? path.join(this.projectRoot, 'Library', 'UnityBrainCache'),
    );
    this.transportFactory = options.transportFactory;
    this.onIndexReady = options.onIndexReady;
  }

  public async start(bypassCooldown = false): Promise<void> {
    if (this.disposed) {
      throw new Error('UnityDaemonClient has been disposed.');
    }
    if (this.transport) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (
      !bypassCooldown &&
      this.lastFailureAt > 0 &&
      Date.now() - this.lastFailureAt < DAEMON_RETRY_COOLDOWN_MS
    ) {
      const remaining = DAEMON_RETRY_COOLDOWN_MS - (Date.now() - this.lastFailureAt);
      throw new Error(
        `UnityBrain.Daemon retry cooldown active after ${this.consecutiveFailures} failure(s) (${remaining}ms remaining).`,
      );
    }

    this.startPromise = this.doStart().catch((err) => {
      if (!this.disposed) {
        this.lastFailureAt = Date.now();
        this.consecutiveFailures++;
      }
      throw err;
    });
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async doStart(): Promise<void> {
    if (this.transportFactory) {
      this.transport = this.transportFactory();
      if (this.onIndexReady && typeof this.transport.onNotification === 'function') {
        this.transport.onNotification('index/ready', (params: unknown) => {
          if (!this.disposed) {
            this.onIndexReady?.(
              (params && typeof params === 'object' ? params : {}) as DaemonIndexReadyEvent,
            );
          }
        });
      }
      return;
    }

    const { dllPath: daemonDll, shadowDir } = resolveDaemonDllPath(this.extensionPath);
    if (!daemonDll) {
      throw new Error('UnityBrain.Daemon.dll was not found in extension binaries.');
    }
    this.shadowDaemonDir = shadowDir;
    const shadowDirSnapshot = this.shadowDaemonDir;

    let child: ChildProcess;
    let conn: MessageConnection;
    try {
      ({ child, conn } = spawnDaemonChildProcess(daemonDll, this.projectRoot, this.cacheDir));
    } catch (err) {
      this.cleanupShadowDir(shadowDirSnapshot);
      throw err;
    }

    this.stderrChunks = [];
    this.stderrBytes = 0;
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const chunkBytes = Buffer.byteLength(text, 'utf8');
      if (this.stderrBytes + chunkBytes <= DAEMON_MAX_STDERR_BYTES) {
        this.stderrChunks.push(text);
        this.stderrBytes += chunkBytes;
      } else {
        const tail = `${this.stderrChunks.join('')}${text}`.slice(-DAEMON_MAX_STDERR_BYTES);
        this.stderrChunks = [tail];
        this.stderrBytes = Buffer.byteLength(tail, 'utf8');
      }
    });

    if (typeof conn.onError === 'function') {
      conn.onError(() => {
        if (this.connection === conn) {
          this.resetConnectionState(!this.disposed);
        }
      });
    }
    if (typeof conn.onClose === 'function') {
      conn.onClose(() => {
        if (this.connection === conn) {
          this.resetConnectionState(false);
        }
      });
    }
    if (this.onIndexReady && typeof conn.onNotification === 'function') {
      conn.onNotification('index/ready', (params: unknown) => {
        if (!this.disposed) {
          this.onIndexReady?.(
            (params && typeof params === 'object' ? params : {}) as DaemonIndexReadyEvent,
          );
        }
      });
    }

    child.on('error', () => {
      if (this.childProcess === child) {
        this.resetConnectionState(!this.disposed);
      }
    });
    child.on('exit', () => {
      if (this.childProcess === child) {
        this.resetConnectionState(!this.disposed);
      }
      this.cleanupShadowDir(shadowDirSnapshot);
    });

    conn.listen();

    if (this.disposed) {
      conn.dispose();
      if (!child.killed) child.kill();
      this.cleanupShadowDir(shadowDirSnapshot);
      throw new Error('UnityDaemonClient was disposed during startup.');
    }

    this.childProcess = child;
    this.connection = conn;
    this.transport = createGracefulChildTransport(conn, child, () => {
      this.cleanupShadowDir(shadowDirSnapshot);
    });
  }

  private resetConnectionState(recordFailure: boolean): void {
    if (recordFailure) {
      this.lastFailureAt = Date.now();
      this.consecutiveFailures++;
    }
    this.consecutiveTimeouts = 0;
    const activeTransport = this.transport;
    this.transport = null;
    const activeConn = this.connection;
    this.connection = null;
    const activeChild = this.childProcess;
    this.childProcess = null;

    if (activeTransport) {
      try {
        activeTransport.dispose();
      } catch {
        // Ignore transport teardown errors
      }
      return;
    }
    if (activeConn) {
      try {
        activeConn.dispose();
      } catch {
        // Ignore connection teardown errors
      }
    }
    if (activeChild && !activeChild.killed) {
      try {
        activeChild.kill();
      } catch {
        // Ignore kill error
      }
    }
    this.cleanupShadowDir();
  }

  private cleanupShadowDir(explicitDir?: string | null): void {
    const dir = explicitDir ?? this.shadowDaemonDir;
    if (!dir) return;
    if (!explicitDir || dir === this.shadowDaemonDir) {
      this.shadowDaemonDir = null;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error while child handle is still releasing
    }
  }

  private async sendRequestWithTimeout<T>(
    method: string,
    params?: unknown,
    bypassCooldown = false,
  ): Promise<T> {
    await this.start(bypassCooldown);
    const activeTransport = this.transport;
    if (!activeTransport || this.disposed) {
      throw new Error('UnityBrain.Daemon transport is unavailable.');
    }

    const timeoutMs =
      method === 'index/rebuild' ? DAEMON_REBUILD_TIMEOUT_MS : DAEMON_REQUEST_TIMEOUT_MS;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const requestPromise = activeTransport.sendRequest<T>(method, params);
    void Promise.resolve(requestPromise).catch(() => {});

    try {
      const result = await Promise.race([
        requestPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const stderrTail = this.stderrChunks.join('').trim();
            const suffix = stderrTail ? ` [stderr: ${stderrTail.slice(-300)}]` : '';
            reject(
              new Error(
                `UnityBrain.Daemon request '${method}' timed out after ${timeoutMs}ms.${suffix}`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      this.lastFailureAt = 0;
      this.consecutiveFailures = 0;
      this.consecutiveTimeouts = 0;
      return result;
    } catch (err) {
      if (!this.disposed) {
        this.lastFailureAt = Date.now();
        this.consecutiveFailures++;
        if (timedOut) {
          this.consecutiveTimeouts++;
          if (method === 'index/rebuild' || this.consecutiveTimeouts >= 3) {
            this.resetConnectionState(false);
          }
        } else {
          this.consecutiveTimeouts = 0;
        }
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async getStatus(): Promise<DaemonIndexStatus> {
    return this.sendRequestWithTimeout<DaemonIndexStatus>('index/status', {});
  }

  public async rebuild(force = false): Promise<{ indexedAssets: number; elapsedMs: number }> {
    if (force) {
      this.lastFailureAt = 0;
      this.consecutiveFailures = 0;
    }
    return this.sendRequestWithTimeout<{ indexedAssets: number; elapsedMs: number }>(
      'index/rebuild',
      { force },
      force,
    );
  }

  public async findByScriptGuid(scriptGuid: string): Promise<AssetUsageLocation[]> {
    const res = await this.sendRequestWithTimeout<{ locations?: AssetUsageLocation[] }>(
      'usage/findByScriptGuid',
      { scriptGuid },
    );
    return res?.locations ?? [];
  }

  public async findByMethod(
    scriptGuid: string | undefined,
    className: string | undefined,
    methodName: string,
  ): Promise<AssetUsageLocation[]> {
    const res = await this.sendRequestWithTimeout<{ locations?: AssetUsageLocation[] }>(
      'usage/findByMethod',
      { scriptGuid, className, methodName },
    );
    return res?.locations ?? [];
  }

  public async findByMethods(
    scriptGuid: string | undefined,
    className: string | undefined,
    methodNames: string[],
  ): Promise<Record<string, AssetUsageLocation[]>> {
    if (methodNames.length === 0) return {};
    try {
      const res = await this.sendRequestWithTimeout<{
        locationsByMethod?: Record<string, AssetUsageLocation[]>;
      }>('usage/findByMethods', { scriptGuid, className, methodNames });
      if (res && typeof res.locationsByMethod === 'object' && res.locationsByMethod !== null) {
        return res.locationsByMethod;
      }
    } catch (err) {
      if (!isMethodNotFoundError(err)) {
        throw err;
      }
    }
    const entries = await Promise.all(
      methodNames.map(async (methodName) => ({
        methodName,
        locations: await this.findByMethod(scriptGuid, className, methodName).catch(() => []),
      })),
    );
    const out: Record<string, AssetUsageLocation[]> = {};
    for (const e of entries) {
      out[e.methodName] = e.locations;
    }
    return out;
  }

  public async getSerializedValues(
    scriptGuid: string,
    fieldName?: string,
  ): Promise<SerializedFieldValueEntry[]> {
    const res = await this.sendRequestWithTimeout<{ fields?: SerializedFieldValueEntry[] }>(
      'inspector/getSerializedValues',
      { scriptGuid, fieldName },
    );
    return res?.fields ?? [];
  }

  public static createConnectionTransport(
    readable: NodeJS.ReadableStream,
    writable: NodeJS.WritableStream,
  ): DaemonClientTransport {
    return createConnectionTransport(readable, writable);
  }

  public static createPassThroughPair(): {
    clientReadable: PassThrough;
    clientWritable: PassThrough;
    serverReadable: PassThrough;
    serverWritable: PassThrough;
  } {
    return createPassThroughPair();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetConnectionState(false);
  }
}
