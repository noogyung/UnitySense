import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createMessageConnection, type MessageConnection } from 'vscode-jsonrpc';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

export interface DaemonClientTransport {
  sendRequest<T = unknown>(method: string, params?: unknown): Promise<T>;
  onNotification?(method: string, handler: (params: unknown) => void): { dispose(): void } | void;
  dispose(): void;
}

export const DAEMON_MAX_STDERR_BYTES = 8192;

export function resolveDotnetExecutable(): string {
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

export function isMethodNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err) {
    return (err as { code?: unknown }).code === -32601;
  }
  return false;
}

export function isPidAlive(pid: number): boolean {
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

export function sweepStaleShadowDirs(runtimeRoot: string): void {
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
    if (isPidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(runtimeRoot, entry.name), { recursive: true, force: true });
    } catch {
      // Ignore in-use directory
    }
  }
}

export function resolveDaemonDllPath(extensionPath: string): {
  dllPath: string | null;
  shadowDir: string | null;
} {
  const extDaemonDll = path.join(extensionPath, 'bin', 'daemon', 'UnityBrain.Daemon.dll');
  if (fs.existsSync(extDaemonDll)) {
    try {
      const runtimeRoot = path.join(os.tmpdir(), 'unitybrain-runtime');
      sweepStaleShadowDirs(runtimeRoot);
      const shadowDir = path.join(runtimeRoot, `daemon-${process.pid}-${Date.now()}`);
      fs.mkdirSync(shadowDir, { recursive: true });
      const sourceDir = path.dirname(extDaemonDll);
      for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        if (entry.isFile()) {
          fs.copyFileSync(path.join(sourceDir, entry.name), path.join(shadowDir, entry.name));
        }
      }
      return {
        dllPath: path.join(shadowDir, 'UnityBrain.Daemon.dll'),
        shadowDir,
      };
    } catch {
      return { dllPath: extDaemonDll, shadowDir: null };
    }
  }

  const candidates = [
    path.join(extensionPath, '..', 'unity-daemon', 'bin', 'Release', 'net10.0', 'UnityBrain.Daemon.dll'),
    path.join(extensionPath, '..', 'unity-daemon', 'bin', 'Debug', 'net10.0', 'UnityBrain.Daemon.dll'),
    path.join(extensionPath, '..', 'unity-daemon', 'bin', 'Release', 'net8.0', 'UnityBrain.Daemon.dll'),
    path.join(extensionPath, '..', 'unity-daemon', 'bin', 'Debug', 'net8.0', 'UnityBrain.Daemon.dll'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { dllPath: candidate, shadowDir: null };
    }
  }
  return { dllPath: null, shadowDir: null };
}

export function createGracefulChildTransport(
  conn: MessageConnection,
  child: ChildProcess,
  onCleanupShadowDir: () => void,
): DaemonClientTransport {
  return {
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
        onCleanupShadowDir();
      }, 250);
      if (typeof killTimer.unref === 'function') {
        killTimer.unref();
      }
    },
  };
}

export function spawnDaemonChildProcess(
  daemonDll: string,
  projectRoot: string,
  cacheDir: string,
): { child: ChildProcess; conn: MessageConnection } {
  const child = spawn(
    resolveDotnetExecutable(),
    [daemonDll, '--project-root', projectRoot, '--cache-dir', cacheDir],
    {
      cwd: projectRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  if (!child.stdout || !child.stdin) {
    child.kill();
    throw new Error('Failed to attach stdio streams to UnityBrain.Daemon child process.');
  }
  const conn = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  return { child, conn };
}

export function createConnectionTransport(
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

export function createPassThroughPair(): {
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
