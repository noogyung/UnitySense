import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import * as vscode from 'vscode';
import {
  createMessageConnection,
  type MessageConnection,
} from 'vscode-jsonrpc';
import {
  StreamMessageReader,
  StreamMessageWriter,
} from 'vscode-jsonrpc/node.js';
import type {
  AssetUsageLocation,
  DaemonIndexStatus,
  SerializedFieldValueEntry,
} from '../contracts/index.ts';
import {
  maskCSharpCommentsAndStrings,
  shortenCSharpType,
  UnityEventCompletionProvider,
} from '../completion/unityEventGenerator.ts';
import { openAssetInUnityEditor } from '../editor/unityEditorIntegration.ts';

export interface DaemonClientTransport {
  sendRequest<T = unknown>(method: string, params?: unknown): Promise<T>;
  onNotification?(method: string, handler: (params: unknown) => void): vscode.Disposable | void;
  dispose(): void;
}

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

export interface CSharpCodeDeclarations {
  classes: Array<{ className: string; line: number }>;
  serializedFields: Array<{ fieldName: string; line: number; className?: string }>;
  methods: Array<{ methodName: string; line: number; className?: string }>;
}

export interface ShowAssetUsagesCommandArgs {
  title: string;
  projectRoot: string;
  locations: AssetUsageLocation[];
}

const DAEMON_REQUEST_TIMEOUT_MS = 15_000;
const DAEMON_REBUILD_TIMEOUT_MS = 60_000;
const DAEMON_RETRY_COOLDOWN_MS = 5_000;
const DAEMON_MAX_STDERR_BYTES = 8192;

function resolveDotnetExecutable(): string {
  const exeName = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  const dotnetRoot = process.env.DOTNET_ROOT?.trim();
  const candidates: string[] = [];
  if (dotnetRoot) {
    candidates.push(path.join(dotnetRoot, exeName));
  }
  if (process.platform === 'win32') {
    candidates.push(
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'dotnet', 'dotnet.exe'),
      path.join(os.homedir(), '.dotnet', 'dotnet.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/usr/local/share/dotnet/dotnet',
      '/opt/homebrew/bin/dotnet',
      path.join(os.homedir(), '.dotnet', 'dotnet'),
    );
  } else {
    candidates.push(
      '/usr/bin/dotnet',
      '/usr/share/dotnet/dotnet',
      path.join(os.homedir(), '.dotnet', 'dotnet'),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'dotnet';
}

function isMethodNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err) {
    return (err as { code?: unknown }).code === -32601;
  }
  return false;
}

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

    const daemonDll = this.resolveDaemonDllPath();
    if (!daemonDll) {
      throw new Error('UnityBrain.Daemon.dll was not found in extension binaries.');
    }
    const shadowDirSnapshot = this.shadowDaemonDir;

    const child = spawn(
      resolveDotnetExecutable(),
      [daemonDll, '--project-root', this.projectRoot, '--cache-dir', this.cacheDir],
      {
        cwd: this.projectRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    if (!child.stdout || !child.stdin) {
      child.kill();
      this.cleanupShadowDir(shadowDirSnapshot);
      throw new Error('Failed to attach stdio streams to UnityBrain.Daemon child process.');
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

    const conn = createMessageConnection(
      new StreamMessageReader(child.stdout),
      new StreamMessageWriter(child.stdin),
    );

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
    this.transport = {
      sendRequest: <T>(method: string, params?: unknown) => conn.sendRequest<T>(method, params),
      dispose: () => {
        try {
          void Promise.resolve(conn.sendRequest('shutdown')).catch(() => {});
        } catch {
          // Ignore closing request error
        }
        try {
          void Promise.resolve(conn.sendNotification('exit')).catch(() => {});
        } catch {
          // Ignore closing notification error
        }
        const killTimer = setTimeout(() => {
          try {
            conn.dispose();
          } catch {
            // Ignore dispose error
          }
          try {
            child.stdin?.end();
          } catch {
            // Ignore stdin close error
          }
          if (!child.killed) {
            try {
              child.kill();
            } catch {
              // Ignore kill error
            }
          }
          this.cleanupShadowDir(shadowDirSnapshot);
        }, 250);
        if (typeof killTimer.unref === 'function') {
          killTimer.unref();
        }
      },
    };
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

  private isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === 'EPERM';
    }
  }

  private sweepStaleShadowDirs(runtimeRoot: string): void {
    if (!fs.existsSync(runtimeRoot)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(runtimeRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = /^daemon-(\d+)-/.exec(entry.name);
      if (!match) continue;
      const pid = Number.parseInt(match[1], 10);
      if (this.isPidAlive(pid)) continue;
      try {
        fs.rmSync(path.join(runtimeRoot, entry.name), { recursive: true, force: true });
      } catch {
        // Ignore in-use directory
      }
    }
  }

  private resolveDaemonDllPath(): string | null {
    const extDaemonDll = path.join(this.extensionPath, 'bin', 'daemon', 'UnityBrain.Daemon.dll');
    if (fs.existsSync(extDaemonDll)) {
      try {
        const runtimeRoot = path.join(os.tmpdir(), 'unitybrain-runtime');
        this.sweepStaleShadowDirs(runtimeRoot);
        const shadowDir = path.join(runtimeRoot, `daemon-${process.pid}-${Date.now()}`);
        fs.mkdirSync(shadowDir, { recursive: true });
        const sourceDir = path.dirname(extDaemonDll);
        for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
          if (entry.isFile()) {
            fs.copyFileSync(path.join(sourceDir, entry.name), path.join(shadowDir, entry.name));
          }
        }
        this.shadowDaemonDir = shadowDir;
        return path.join(shadowDir, 'UnityBrain.Daemon.dll');
      } catch {
        return extDaemonDll;
      }
    }

    const candidates = [
      path.join(this.extensionPath, '..', 'unity-daemon', 'bin', 'Release', 'net10.0', 'UnityBrain.Daemon.dll'),
      path.join(this.extensionPath, '..', 'unity-daemon', 'bin', 'Debug', 'net10.0', 'UnityBrain.Daemon.dll'),
      path.join(this.extensionPath, '..', 'unity-daemon', 'bin', 'Release', 'net8.0', 'UnityBrain.Daemon.dll'),
      path.join(this.extensionPath, '..', 'unity-daemon', 'bin', 'Debug', 'net8.0', 'UnityBrain.Daemon.dll'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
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
    // Prevent unhandled rejection if timeout wins the race and the underlying connection disposes later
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
      // Fallback for legacy mock transports that only implement usage/findByMethod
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
    const conn = createMessageConnection(
      new StreamMessageReader(readable),
      new StreamMessageWriter(writable),
    );
    conn.listen();
    return {
      sendRequest: <T>(method: string, params?: unknown) => conn.sendRequest<T>(method, params),
      onNotification: (method: string, handler: (params: unknown) => void) =>
        conn.onNotification(method, handler),
      dispose: () => conn.dispose(),
    };
  }

  public static createPassThroughPair(): {
    clientReadable: PassThrough;
    clientWritable: PassThrough;
    serverReadable: PassThrough;
    serverWritable: PassThrough;
  } {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    return {
      clientReadable: serverToClient,
      clientWritable: clientToServer,
      serverReadable: clientToServer,
      serverWritable: serverToClient,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetConnectionState(false);
  }
}

export async function readMetaGuid(assetFilePath: string): Promise<string | null> {
  const metaPath = `${assetFilePath}.meta`;
  try {
    const content = await fs.promises.readFile(metaPath, 'utf8');
    const match = /^\s*guid:\s*([0-9a-fA-F]{32})\b/m.exec(content);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

const SERIALIZE_FIELD_ATTR_REGEX = /\b(?:field\s*:\s*)?(?:UnityEngine\.)?SerializeField\b/;
const CSHARP_TYPE_PATTERN =
  '[A-Za-z_][A-Za-z0-9_.?\\[\\]]*(?:\\s*<[^<>]*(?:<[^<>]*>[^<>]*)*>)?(?:\\[\\]|\\?)*';
const CSHARP_METHOD_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|async|static|sealed|new|unsafe|extern|partial)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)(?:\\s*<[^<>]+>)?\\s*\\(`,
);
const CSHARP_FIELD_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|readonly|volatile|new)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(?:=|;)`,
);
const CSHARP_AUTOPROP_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|new)\\s+)*${CSHARP_TYPE_PATTERN}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{\\s*get\\b`,
);
const CSHARP_ALLMAN_AUTOPROP_HEADER_REGEX = new RegExp(
  `^(?:(?:public|private|protected|internal|virtual|override|new)\\s+)*(${CSHARP_TYPE_PATTERN})\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(\\{)?$`,
);

function consumeAttributesOnLine(
  trimmedLine: string,
  initialBracketDepth: number,
): {
  rest: string;
  hasSerializeField: boolean;
  bracketDepth: number;
} {
  let i = 0;
  let depth = initialBracketDepth;
  let hasSerializeField = false;
  let attrStart = depth > 0 ? 0 : -1;

  while (i < trimmedLine.length) {
    if (depth === 0) {
      while (i < trimmedLine.length && /\s/.test(trimmedLine[i])) i++;
      if (i >= trimmedLine.length || trimmedLine[i] !== '[') {
        break;
      }
      attrStart = i;
      depth = 1;
      i++;
    } else {
      const ch = trimmedLine[i];
      if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth--;
        if (depth === 0) {
          const attrSegment = trimmedLine.slice(attrStart, i + 1);
          if (SERIALIZE_FIELD_ATTR_REGEX.test(attrSegment)) {
            hasSerializeField = true;
          }
          attrStart = -1;
        }
      }
      i++;
    }
  }

  if (depth > 0 && attrStart >= 0) {
    const partialAttr = trimmedLine.slice(attrStart);
    if (SERIALIZE_FIELD_ATTR_REGEX.test(partialAttr)) {
      hasSerializeField = true;
    }
    return {
      rest: '',
      hasSerializeField,
      bracketDepth: depth,
    };
  }

  return {
    rest: trimmedLine.slice(i).trim(),
    hasSerializeField,
    bracketDepth: 0,
  };
}

export function parseCSharpDeclarations(sourceText: string): CSharpCodeDeclarations {
  const classes: Array<{ className: string; line: number }> = [];
  const serializedFields: Array<{ fieldName: string; line: number; className?: string }> = [];
  const methods: Array<{ methodName: string; line: number; className?: string }> = [];

  const lines = maskCSharpCommentsAndStrings(sourceText).split(/\r?\n/);
  let pendingSerializeField = false;
  let attrBracketDepth = 0;
  let pendingAutoProp: {
    fieldName: string;
    line: number;
    className: string;
    openedBrace: boolean;
  } | null = null;
  let braceDepth = 0;
  let pendingClass: { className: string; memberBraceDepth: number } | null = null;
  const classStack: Array<{ className: string; memberBraceDepth: number }> = [];
  const nonMethodKeywords = new Set([
    'if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'return', 'throw',
    'else', 'new', 'class', 'struct', 'interface', 'enum', 'namespace', 'get', 'set', 'add', 'remove',
  ]);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      continue;
    }

    const { rest, hasSerializeField, bracketDepth: nextAttrDepth } = consumeAttributesOnLine(
      trimmed,
      attrBracketDepth,
    );
    attrBracketDepth = nextAttrDepth;
    if (hasSerializeField) {
      pendingSerializeField = true;
    }

    if (attrBracketDepth > 0) {
      continue;
    }

    let handledAutoProp = false;
    if (pendingAutoProp && rest.length > 0) {
      if (!pendingAutoProp.openedBrace) {
        if (/^\{\s*get\b/.test(rest)) {
          serializedFields.push({
            fieldName: pendingAutoProp.fieldName,
            line: pendingAutoProp.line,
            className: pendingAutoProp.className,
          });
          pendingAutoProp = null;
          handledAutoProp = true;
        } else if (rest === '{') {
          pendingAutoProp.openedBrace = true;
          handledAutoProp = true;
        } else {
          pendingAutoProp = null;
        }
      } else {
        if (/^get\b/.test(rest)) {
          serializedFields.push({
            fieldName: pendingAutoProp.fieldName,
            line: pendingAutoProp.line,
            className: pendingAutoProp.className,
          });
          handledAutoProp = true;
        }
        pendingAutoProp = null;
      }
    }

    if (!handledAutoProp && rest.length > 0) {
      const classMatch = /^(?:public|internal|private|protected|abstract|sealed|static|partial|\s)*\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        rest,
      );
      const currentClass = classStack[classStack.length - 1];
      if (classMatch) {
        classes.push({ className: classMatch[1], line: i });
        pendingSerializeField = false;
        pendingClass = { className: classMatch[1], memberBraceDepth: -1 };
      } else if (currentClass && braceDepth === currentClass.memberBraceDepth) {
        const methodMatch = CSHARP_METHOD_REGEX.exec(rest);
        if (
          methodMatch &&
          !nonMethodKeywords.has(methodMatch[1]) &&
          !nonMethodKeywords.has(methodMatch[2])
        ) {
          methods.push({ methodName: methodMatch[2], line: i, className: currentClass.className });
          pendingSerializeField = false;
        } else {
          const isPublicField =
            /\bpublic\b/.test(rest) && !/\b(?:static|const|readonly)\b/.test(rest);
          const fieldMatch = CSHARP_FIELD_REGEX.exec(rest);
          const autoPropMatch = pendingSerializeField
            ? CSHARP_AUTOPROP_REGEX.exec(rest)
            : null;
          const allmanPropMatch =
            pendingSerializeField && !rest.includes('(') && !rest.includes('=') && !rest.includes(';')
              ? CSHARP_ALLMAN_AUTOPROP_HEADER_REGEX.exec(rest)
              : null;
          if (
            fieldMatch &&
            !nonMethodKeywords.has(fieldMatch[1]) &&
            !nonMethodKeywords.has(fieldMatch[2]) &&
            (pendingSerializeField || isPublicField) &&
            !rest.split('=')[0].includes('(')
          ) {
            serializedFields.push({
              fieldName: fieldMatch[2],
              line: i,
              className: currentClass.className,
            });
            pendingSerializeField = false;
          } else if (autoPropMatch && !rest.includes('(')) {
            serializedFields.push({
              fieldName: autoPropMatch[1],
              line: i,
              className: currentClass.className,
            });
            pendingSerializeField = false;
          } else if (
            allmanPropMatch &&
            !nonMethodKeywords.has(allmanPropMatch[1]) &&
            !nonMethodKeywords.has(allmanPropMatch[2])
          ) {
            pendingAutoProp = {
              fieldName: allmanPropMatch[2],
              line: i,
              className: currentClass.className,
              openedBrace: Boolean(allmanPropMatch[3]),
            };
            pendingSerializeField = false;
          } else {
            pendingSerializeField = false;
          }
        }
      }
    }

    for (const ch of trimmed) {
      if (ch === '{') {
        braceDepth++;
        if (pendingClass) {
          pendingClass.memberBraceDepth = braceDepth;
          classStack.push(pendingClass);
          pendingClass = null;
        }
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        while (
          classStack.length > 0 &&
          braceDepth < classStack[classStack.length - 1].memberBraceDepth
        ) {
          classStack.pop();
        }
      }
    }
  }

  return { classes, serializedFields, methods };
}

export class UnityAssetUsageCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly projectRoot: string;
  private readonly daemonClient: UnityDaemonClient;
  private readonly eventProvider: UnityEventCompletionProvider;
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();

  public readonly onDidChangeCodeLenses: vscode.Event<void> = this.onDidChangeEmitter.event;

  constructor(
    projectRoot: string,
    daemonClient: UnityDaemonClient,
    eventProvider?: UnityEventCompletionProvider,
  ) {
    this.projectRoot = path.resolve(projectRoot);
    this.daemonClient = daemonClient;
    this.eventProvider =
      eventProvider ?? new UnityEventCompletionProvider({ projectRoot: this.projectRoot });
  }

  public refresh(): void {
    this.onDidChangeEmitter.fire();
  }

  public async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens[]> {
    const enabled = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('codeLens.enabled', true);
    if (!enabled || document.languageId !== 'csharp' || token.isCancellationRequested) {
      return [];
    }

    const sourceText = document.getText();
    const decls = parseCSharpDeclarations(sourceText);
    if (decls.classes.length === 0) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const primaryClass = decls.classes[0].className;

    const appendUnityEventMethodLenses = () => {
      for (const method of decls.methods) {
        const methodOffset = document.offsetAt(new vscode.Position(method.line, 0));
        const evInfo = this.eventProvider.findUnityEventInfo(sourceText, methodOffset, method.methodName);
        if (!evInfo) continue;

        const shortOwner = shortenCSharpType(evInfo.apiType.fullName);
        const perfBadge = evInfo.event.isPerformanceCritical ? ', 매 프레임 호출' : '';
        const range = new vscode.Range(method.line, 0, method.line, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: `$(symbol-event) ${shortOwner}${perfBadge}`,
            command: 'unitySense.generateEventFunctions',
            tooltip: `[UnitySense] ${evInfo.apiType.fullName}.${evInfo.event.name}: ${evInfo.event.description}`,
          }),
        );
      }
    };

    const scriptGuid = await readMetaGuid(document.fileName);
    if (!scriptGuid || token.isCancellationRequested) {
      appendUnityEventMethodLenses();
      return lenses;
    }

    const showSerializedFieldValues = vscode.workspace
      .getConfiguration('unitySense')
      .get<boolean>('codeLens.showSerializedFieldValues', false);

    let scriptUsages: AssetUsageLocation[] = [];
    let serializedValues: SerializedFieldValueEntry[] = [];
    try {
      [scriptUsages, serializedValues] = await Promise.all([
        this.daemonClient.findByScriptGuid(scriptGuid),
        showSerializedFieldValues
          ? this.daemonClient.getSerializedValues(scriptGuid)
          : Promise.resolve<SerializedFieldValueEntry[]>([]),
      ]);
    } catch {
      appendUnityEventMethodLenses();
      return lenses;
    }

    if (token.isCancellationRequested) {
      return lenses;
    }

    // 1. Class-level Asset Usage CodeLenses
    const classTitle = this.formatClassUsageSummary(scriptUsages);
    for (const cls of decls.classes) {
      const range = new vscode.Range(cls.line, 0, cls.line, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: classTitle,
          command: 'unitySense.showAssetUsages',
          tooltip: '[UnitySense] 클릭하여 이 스크립트를 참조하는 유니티 씬/프리팹/에셋 목록으로 이동합니다',
          arguments: [
            {
              title: `[UnitySense] ${cls.className} 에셋 참조 위치`,
              projectRoot: this.projectRoot,
              locations: scriptUsages,
            } satisfies ShowAssetUsagesCommandArgs,
          ],
        }),
      );
    }

    // 2. Field-level Inspector Serialized Values CodeLenses (opt-in, hidden by default)
    if (showSerializedFieldValues && serializedValues.length > 0) {
      const valuesByField = new Map<string, SerializedFieldValueEntry[]>();
      for (const entry of serializedValues) {
        const normalizedFieldName = entry.fieldName.replace(
          /<([A-Za-z_][A-Za-z0-9_]*)>k__BackingField/g,
          '$1',
        );
        const directList = valuesByField.get(normalizedFieldName) ?? [];
        directList.push(entry);
        valuesByField.set(normalizedFieldName, directList);

        const dotIdx = normalizedFieldName.indexOf('.');
        if (dotIdx > 0) {
          const rootField = normalizedFieldName.slice(0, dotIdx);
          const subPath = normalizedFieldName.slice(dotIdx + 1);
          const rootList = valuesByField.get(rootField) ?? [];
          rootList.push({
            ...entry,
            value: `${subPath}=${entry.value}`,
          });
          valuesByField.set(rootField, rootList);
        }
      }

      for (const field of decls.serializedFields) {
        const entries = valuesByField.get(field.fieldName);
        if (!entries || entries.length === 0) {
          continue;
        }

        const preview = entries
          .slice(0, 3)
          .map((e) => `${e.value} (${path.basename(e.assetPath, path.extname(e.assetPath))})`)
          .join(', ');
        const suffix = entries.length > 3 ? ` 외 ${entries.length - 3}곳` : '';
        const fieldLocations: AssetUsageLocation[] = entries.map((e) => ({
          assetPath: e.assetPath,
          assetType: e.assetType,
          assetGuid: '',
          gameObjectPath: e.gameObjectPath,
          fileId: e.fileId,
          line: e.line,
          usageKind: 'component',
          serializedValues: { [e.fieldName]: e.value },
        }));

        const range = new vscode.Range(field.line, 0, field.line, 0);
        lenses.push(
          new vscode.CodeLens(range, {
            title: `$(settings-gear) [UnitySense] 인스펙터 값: ${preview}${suffix}`,
            command: 'unitySense.showAssetUsages',
            tooltip: `[UnitySense] 유니티 에셋에 직렬화된 '${field.fieldName}' 필드 값 보기`,
            arguments: [
              {
                title: `[UnitySense] ${field.className ?? primaryClass}.${field.fieldName} 인스펙터 직렬화 값`,
                projectRoot: this.projectRoot,
                locations: fieldLocations,
              } satisfies ShowAssetUsagesCommandArgs,
            ],
          }),
        );
      }
    }

    // 3. Method-level UnityEvent callback CodeLenses (batched RPC per class)
    const candidateMethods = decls.methods.slice(0, 40);
    const methodsByClass = new Map<string, typeof candidateMethods>();
    for (const m of candidateMethods) {
      const clsName = m.className ?? primaryClass;
      const group = methodsByClass.get(clsName) ?? [];
      group.push(m);
      methodsByClass.set(clsName, group);
    }
    const locationsByClass = new Map<string, Record<string, AssetUsageLocation[]>>();
    await Promise.all(
      Array.from(methodsByClass.entries()).map(async ([clsName, group]) => {
        const res = await this.daemonClient
          .findByMethods(
            scriptGuid,
            clsName,
            group.map((m) => m.methodName),
          )
          .catch(() => ({} as Record<string, AssetUsageLocation[]>));
        locationsByClass.set(clsName, res);
      }),
    );
    const methodResults = candidateMethods.map((m) => {
      const clsName = m.className ?? primaryClass;
      return {
        method: m,
        locations: locationsByClass.get(clsName)?.[m.methodName] ?? [],
      };
    });

    if (token.isCancellationRequested) {
      return [];
    }

    for (const item of methodResults) {
      if (item.locations.length === 0) {
        continue;
      }
      const range = new vscode.Range(item.method.line, 0, item.method.line, 0);
      const count = item.locations.length;
      lenses.push(
        new vscode.CodeLens(range, {
          title: `$(zap) [UnitySense] 이벤트 콜백 ${count}곳`,
          command: 'unitySense.showAssetUsages',
          tooltip: `[UnitySense] ${item.method.methodName}()를 호출하는 UnityEvent 바인딩 보기`,
          arguments: [
            {
              title: `[UnitySense] ${item.method.className ?? primaryClass}.${item.method.methodName}() 이벤트 콜백 목록`,
              projectRoot: this.projectRoot,
              locations: item.locations,
            } satisfies ShowAssetUsagesCommandArgs,
          ],
        }),
      );
    }

    appendUnityEventMethodLenses();
    return lenses;
  }

  private formatClassUsageSummary(locations: AssetUsageLocation[]): string {
    if (locations.length === 0) {
      return '$(symbol-reference) [UnitySense] 에셋 참조 0곳';
    }

    let scenes = 0;
    let prefabs = 0;
    let assets = 0;
    for (const loc of locations) {
      if (loc.assetType === 'scene') scenes++;
      else if (loc.assetType === 'prefab') prefabs++;
      else assets++;
    }

    const parts: string[] = [];
    if (scenes > 0) parts.push(`씬 ${scenes}개`);
    if (prefabs > 0) parts.push(`프리팹 ${prefabs}개`);
    if (assets > 0) parts.push(`에셋 ${assets}개`);

    const total = locations.length;
    return `$(symbol-reference) [UnitySense] 에셋 참조 ${total}곳 (${parts.join(', ')})`;
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}

export function registerShowAssetUsagesCommand(defaultProjectRoot: string): vscode.Disposable {
  return vscode.commands.registerCommand('unitySense.showAssetUsages', async (rawArgs?: unknown) => {
    const args = rawArgs as ShowAssetUsagesCommandArgs | undefined;
    const locations = args?.locations ?? [];
    const root = args?.projectRoot ?? defaultProjectRoot;

    if (locations.length === 0) {
      await vscode.window.showInformationMessage('[UnitySense] 이 심볼을 참조하는 유니티 씬/프리팹/에셋이 없습니다.');
      return undefined;
    }

    interface UsageQuickPickItem extends vscode.QuickPickItem {
      location: AssetUsageLocation;
    }

    const items: UsageQuickPickItem[] = locations.map((loc) => ({
      label: `${loc.assetPath}:${loc.line}`,
      description: loc.gameObjectPath,
      detail: loc.methodName
        ? `[UnitySense] UnityEvent 콜백 -> ${loc.methodName}()`
        : loc.usageKind === 'prefabOverride'
          ? '[UnitySense] 프리팹 오버라이드'
          : `[UnitySense] 컴포넌트 참조 (${loc.assetType})`,
      location: loc,
    }));

    const picked = await vscode.window.showQuickPick<UsageQuickPickItem>(items, {
      placeHolder: args?.title ?? '[UnitySense] 이동할 유니티 에셋 참조 위치를 선택하세요',
    });

    const selected = Array.isArray(picked) ? picked[0] : picked;
    if (!selected) {
      return undefined;
    }

    const targetPath = path.resolve(root, selected.location.assetPath);
    const openedInUnity = await openAssetInUnityEditor(
      root,
      selected.location.assetPath,
      selected.location.gameObjectPath,
    );
    if (openedInUnity) {
      void vscode.window.showInformationMessage(
        `[UnitySense] Unity Editor에서 '${selected.location.assetPath}' (${selected.location.gameObjectPath}) 위치를 열었습니다.`,
      );
      return selected.location;
    }

    const targetUri = vscode.Uri.file(targetPath);
    const targetLine = Math.max(0, selected.location.line - 1);
    const pos = new vscode.Position(targetLine, 0);

    const doc = await vscode.workspace.openTextDocument(targetUri);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preserveFocus: false,
    });
    return selected.location;
  });
}
