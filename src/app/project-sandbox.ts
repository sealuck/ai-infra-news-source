import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { root } from '../db/connection.js';
import { openWindowsProject, windowsProjectRuntime } from './project-sandbox-windows.js';

export function insideProject(base: string, path: string) {
  const actual = realpathSync(path);
  const offset = relative(realpathSync(base), actual);
  assert(!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..\\') && !offset.startsWith('../'),
    '路径不在 AI Infra 项目内。');
  return actual;
}

function findExecutable(name: string) {
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(folder => join(folder, name)).find(path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

const subprocess = (command: string, args: string[], timeout: number, environment: NodeJS.ProcessEnv, signal?: AbortSignal) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const abort = () => { child.kill('SIGKILL'); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => { child.kill(); reject(new Error('项目代理执行超时。')); }, timeout);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-120_000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_000); });
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => { cleanup(); if (signal?.aborted) reject(signal.reason); else resolve({ code, stdout, stderr }); });
  });

function runtimeEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|temp|tmp)$/i.test(key)));
}

async function runLinuxProjectCommand(sandbox: ReturnType<typeof linuxProjectSandbox>, scratch: string, command: string, seconds: number, signal?: AbortSignal) {
  assert(command.trim() && command.length <= 18000, '请输入有效的项目命令。');
  const { workspace, runtime, launcher, systemRoots } = sandbox;
  const local = (path: string) => insideProject(workspace, join(workspace, path));
  const args = [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...systemRoots.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind', runtime, '/runtime', '--dir', '/workspace', '--dir', '/workspace/var',
    '--bind', join(scratch, 'dist'), '/workspace/dist',
    '--ro-bind', join(scratch, 'data'), '/workspace/var/project-data',
    '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'CI', '1',
    '--setenv', 'LANG', 'C.UTF-8', '--chdir', '/workspace'];
  for (const path of ['src', 'test', 'config', 'prompts', 'docs', 'public', 'scripts', 'examples', 'inputs',
    'README.md', 'package.json', 'tsconfig.json', 'package-lock.json']) {
    if (existsSync(join(workspace, path))) args.push('--bind', local(path), '/workspace/' + path);
  }
  for (const path of ['node_modules', 'outputs', 'src/app/project-agent.ts', 'src/app/project-agent-tools.ts', 'src/app/project-sandbox.ts']) {
    if (existsSync(join(workspace, path))) args.push('--ro-bind', local(path), '/workspace/' + path);
  }
  const limit = Math.min(90, Math.max(1, seconds));
  args.push('--', '/usr/bin/timeout', '--kill-after=2', String(limit), '/bin/bash', '-c', command);
  return subprocess(launcher, args, (limit + 10) * 1000, runtimeEnvironment(), signal);
}

function linuxProjectSandbox(workspace: string) {
  const project = insideProject(root, workspace);
  const systemRoots = ['/usr', '/bin', '/lib', '/lib64'];
  assert(process.platform === 'linux', '开发模式支持 Windows 和 Linux。');
  const launcher = findExecutable('bwrap');
  assert(launcher, 'Linux 开发模式需要从系统软件源安装 bubblewrap。');
  const runtime = dirname(dirname(realpathSync(process.execPath)));
  return { workspace: project, launcher, runtime, systemRoots: systemRoots.filter(existsSync) };
}

export function checkProjectSandbox(workspace = root) {
  if (process.platform === 'win32') {
    insideProject(root, workspace);
    windowsProjectRuntime();
  } else {
    linuxProjectSandbox(workspace);
  }
}

export function openProjectSandbox(db: DatabaseSync, workspace = root) {
  const project = insideProject(root, workspace);
  const sandbox = process.platform === 'win32' ? undefined : linuxProjectSandbox(project);
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'ai-infra-tools-'));
  const directory = realpathSync(scratch.path);
  const snapshot = join(directory, 'data/news.sqlite');
  const windows = sandbox ? undefined : openWindowsProject(project, directory);
  mkdirSync(join(directory, 'data'));
  mkdirSync(join(directory, 'dist'));
  let snapshotReady = false;
  return {
    description: sandbox
      ? 'Run Bash in the isolated AI Infra workspace at /workspace. Read-only data: /workspace/var/project-data/news.sqlite.'
      : 'Run PowerShell 7 in the isolated AI Infra project copy. Source edits are written back after a successful command. Run Test-AiInfraProject for the full suite, use Invoke-AiInfraNode for Node, and read $env:AI_INFRA_DATA_SNAPSHOT for the read-only SQLite copy.',
    async run(command: string, seconds: number, signal?: AbortSignal) {
      if (!snapshotReady) {
        await backup(db, snapshot);
        const copy = new DatabaseSync(snapshot);
        try {
          copy.exec('PRAGMA journal_mode=DELETE');
          if (copy.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'assistant_turn'").get()) {
            copy.exec('PRAGMA secure_delete=ON; DELETE FROM assistant_turn');
          }
        } finally { copy.close(); }
        snapshotReady = true;
      }
      signal?.throwIfAborted();
      return sandbox ? runLinuxProjectCommand(sandbox, directory, command, seconds, signal) : windows!(command, seconds, signal);
    },
    invalidate: () => { snapshotReady = false; },
    close: () => scratch.remove(),
  };
}
