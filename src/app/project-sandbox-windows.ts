import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, rm } from 'node:fs/promises';
import {
  constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, closeSync, readSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { root } from '../db/connection.js';

const execute = promisify(execFile);
const editable = ['src', 'test', 'config', 'prompts', 'docs', 'public', 'scripts', 'examples', 'inputs',
  'README.md', 'package.json', 'package-lock.json', 'tsconfig.json'];
const protectedFiles = new Set([
  'src/app/project-agent.ts', 'src/app/project-agent-tools.ts', 'src/app/project-sandbox.ts',
  'src/app/project-sandbox-windows.ts', 'scripts/windows-project-runner.cs', 'scripts/windows-project-shell.ps1',
]);

function projectFile(path: string) {
  const names = path.toLowerCase().split(sep);
  return names.every(name => !name.startsWith('.') && !/[:\x00-\x1f]/.test(name) &&
    !/^(?:node_modules|var|dist)$|\.(?:pem|pfx|p12|key|sqlite[3]?|db)$/i.test(name));
}

export function windowsProjectRuntime() {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  const compiler = join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const shell = [process.env.AI_NEWS_PROJECT_PWSH, ...(process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(folder => join(folder, 'pwsh.exe'))].find(path => path && isAbsolute(path) && existsSync(path));
  assert(shell, 'Windows 开发模式需要 PowerShell 7（pwsh.exe）。安装后将其加入 PATH，或设置 AI_NEWS_PROJECT_PWSH。');
  assert(existsSync(compiler), 'Windows 开发模式需要系统的 .NET Framework 4.x 编译器。');
  return { compiler, shell: realpathSync(shell), windows };
}

// A root and each intermediate directory must resolve inside the original tree.
// Windows symlinks and junctions are never traversed by the write-back process.
function pathInfo(base: string, path: string) {
  let current = base;
  const parts = path.split(sep);
  for (const [index, part] of parts.entries()) {
    assert(part && part !== '..' && part !== '.' && !part.includes(':'), '隔离目录包含无效路径。');
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) return undefined;
    assert(!entry.isSymbolicLink() && realpathSync(current).toLowerCase() === current.toLowerCase(),
      '隔离目录包含链接或重解析路径。');
    if (index < parts.length - 1) assert(entry.isDirectory(), '项目目录结构已被修改。');
    if (index === parts.length - 1) return entry;
  }
  return undefined;
}

type FileState = { path: string; hash: string };

function readProjectFile(base: string, path: string) {
  const info = pathInfo(base, path);
  assert(info && info.isFile() && info.nlink === 1, '仅可写回项目中的普通文件。');
  assert(info.size <= 16 * 1024 * 1024, '项目文件超过 16 MB。');
  return readFileSync(join(base, path));
}

function fingerprint(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function scan(base: string, includeProtected = false) {
  const files = new Map<string, FileState>();
  function visit(path: string) {
    if (!projectFile(path) || (!includeProtected && protectedFiles.has(path.toLowerCase().replaceAll(sep, '/')))) return;
    const info = pathInfo(base, path);
    if (!info) return;
    if (info.isDirectory()) {
      for (const member of readdirSync(join(base, path))) visit(join(path, member));
    } else {
      const key = path.toLowerCase();
      assert(!files.has(key), '项目中存在 Windows 无法区分的文件名。');
      files.set(key, { path, hash: fingerprint(readProjectFile(base, path)) });
    }
  }
  for (const path of editable) visit(path);
  return files;
}

function copyBack(workspace: string, staged: string, baseline: Map<string, FileState>) {
  const final = scan(staged);
  const changes: { path: string; before?: Buffer; after?: Buffer }[] = [];
  let bytes = 0;
  for (const key of new Set([...baseline.keys(), ...final.keys()])) {
    const prior = baseline.get(key);
    const next = final.get(key);
    if (prior?.hash === next?.hash && prior?.path === next?.path) continue;
    assert(!prior || !next || prior.path === next.path, '写回时无法安全处理仅大小写不同的重命名。');
    const path = next?.path ?? prior!.path;
    const before = prior ? readProjectFile(workspace, prior.path) : undefined;
    const after = next ? readProjectFile(staged, next.path) : undefined;
    assert(!prior || fingerprint(before!) === prior.hash, '项目文件在命令运行期间已被修改：' + path);
    bytes += (before?.length ?? 0) + (after?.length ?? 0);
    assert(changes.length < 200 && bytes <= 32 * 1024 * 1024, '单次写回最多 200 个文件、共 32 MB。');
    changes.push({ path, before, after });
  }

  function check(path: string, expected?: Buffer) {
    const info = pathInfo(workspace, path);
    if (expected) {
      assert(info?.isFile() && readProjectFile(workspace, path).equals(expected), '项目文件已被其他操作修改：' + path);
    } else {
      assert(!info, '项目中已有同名文件：' + path);
    }
  }

  function replace(path: string, before?: Buffer, after?: Buffer) {
    check(path, before);
    const target = join(workspace, path);
    if (!after) {
      unlinkSync(target);
      return;
    }
    let parent = '';
    for (const segment of path.split(sep).slice(0, -1)) {
      parent = join(parent, segment);
      const info = pathInfo(workspace, parent);
      if (info) assert(info.isDirectory(), '写回目标的上级路径不是目录。');
      else mkdirSync(join(workspace, parent));
    }
    const temporary = join(dirname(target), '.ai-infra-' + randomUUID());
    writeFileSync(temporary, after, { flag: 'wx' });
    try {
      check(path, before);
      if (before) renameSync(temporary, target);
      else linkSync(temporary, target); // The new name must still be unoccupied.
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }
  for (const change of changes) check(change.path, change.before);
  const applied: typeof changes = [];
  try {
    for (const change of changes) {
      replace(change.path, change.before, change.after);
      applied.push(change);
    }
  } catch (error) {
    const conflicts: string[] = [];
    for (const change of applied.reverse()) {
      try { replace(change.path, change.after, change.before); }
      catch { conflicts.push(change.path); }
    }
    if (conflicts.length) throw new Error('写回失败，且下列文件无法自动恢复：' + conflicts.join('、'), { cause: error });
    throw error;
  }
  return { baseline: final, changedFiles: changes.map(change => change.path.replaceAll(sep, '/')) };
}

function outputTail(scratch: string) {
  const location = 'scratch' + sep + 'output.txt';
  const info = pathInfo(scratch, location);
  if (!info) return '';
  assert(info.isFile() && info.nlink === 1, '隔离命令返回了无效输出文件。');
  const size = Math.min(info.size, 120_000);
  const buffer = Buffer.alloc(size);
  const file = openSync(join(scratch, location), 'r');
  try { return buffer.subarray(0, readSync(file, buffer, 0, size, info.size - size)).toString('utf8'); }
  finally { closeSync(file); }
}

export function openWindowsProject(workspace: string, scratch: string) {
  const { windows, shell, compiler } = windowsProjectRuntime();
  const staged = join(scratch, 'workspace');
  const runtime = join(scratch, 'runtime');
  const windowsEnvironment = { SystemRoot: windows, WINDIR: windows, ProgramData: process.env.ProgramData,
    TEMP: scratch, TMP: scratch, PATH: join(windows, 'System32') };
  const runner = join(scratch, 'runner.exe');
  let baseline: Map<string, FileState> | undefined;
  let invalid = false;

  async function copySources() {
    const initial = scan(workspace, true);
    for (const { path } of initial.values()) {
      const target = join(staged, path);
      await mkdir(dirname(target), { recursive: true });
      const contents = readProjectFile(workspace, path);
      assert(fingerprint(contents) === initial.get(path.toLowerCase())?.hash, '项目在准备隔离副本时已被修改。');
      writeFileSync(target, contents, { flag: 'wx' });
    }
    return new Map([...initial].filter(([path]) => !protectedFiles.has(path.replaceAll(sep, '/'))));
  }

  async function prepare() {
    for (const path of [staged, runtime, join(staged, 'dist'), join(scratch, 'scratch')]) await mkdir(path, { recursive: true });
    const initial = await copySources();
    // A checkout may be a disposable project copy. The trusted launcher always comes from the running app.
    const prepared = await Promise.allSettled([
      cp(dirname(shell), join(runtime, 'powershell'), { recursive: true, mode: constants.COPYFILE_FICLONE }),
      cp(process.execPath, join(runtime, 'node.exe'), { mode: constants.COPYFILE_FICLONE }),
      cp(join(workspace, 'node_modules'), join(staged, 'node_modules'), { recursive: true, mode: constants.COPYFILE_FICLONE }),
      cp(join(root, 'scripts/windows-project-shell.ps1'), join(scratch, 'entry.ps1')),
      execute(compiler, ['/nologo', '/optimize+', '/out:' + runner, join(root, 'scripts/windows-project-runner.cs')],
        { cwd: root, env: windowsEnvironment, windowsHide: true, timeout: 20_000 }),
    ]);
    for (const result of prepared) if (result.status === 'rejected') throw result.reason;
    return initial;
  }

  return async (command: string, seconds: number, signal?: AbortSignal) => {
    assert(!invalid, '此任务的隔离环境已失效。请开始一个新任务。');
    assert(command.trim() && command.length <= 18000, '请输入有效的项目命令。');
    try {
      baseline ??= await prepare();
      signal?.throwIfAborted();
      const output = join(scratch, 'scratch', 'output.txt');
      if (lstatSync(output, { throwIfNoEntry: false })) unlinkSync(output);
      writeFileSync(join(scratch, 'command.ps1'), command);
      // The runner owns the Windows job and the profile cleanup. Let it drain the job before returning.
      const cancel = () => { writeFileSync(join(scratch, 'stop'), ''); };
      signal?.addEventListener('abort', cancel, { once: true });
      const result = await execute(runner, [scratch, String(seconds)], {
        cwd: scratch, env: windowsEnvironment, windowsHide: true, timeout: (seconds + 40) * 1000, maxBuffer: 256 * 1024,
      }).then(value => ({ code: 0, stderr: value.stderr }), error => {
        if (typeof error.code !== 'number') throw error;
        return { code: error.code as number, stderr: String(error.stderr ?? '') };
      }).finally(() => signal?.removeEventListener('abort', cancel));
      signal?.throwIfAborted();
      const stdout = outputTail(scratch);
      if (result.code !== 0) {
        invalid = result.code === 124 || result.code === 125;
        if (!invalid) {
          // Rebuild from the host so a later read-only command cannot commit a failed edit.
          for (const path of [...editable, 'dist']) await rm(join(staged, path), { recursive: true, force: true });
          await mkdir(join(staged, 'dist'));
          baseline = await copySources();
        }
        return { ...result, stdout, changedFiles: [],
          message: invalid ? '命令超时或隔离环境失败，改动没有写回。' : '命令失败，本次改动已丢弃。' };
      }
      const applied = copyBack(workspace, staged, baseline);
      baseline = applied.baseline;
      return { ...result, stdout, changedFiles: applied.changedFiles };
    } catch (error) {
      invalid = true;
      throw error;
    }
  };
}
