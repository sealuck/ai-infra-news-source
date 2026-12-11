import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = join(root, 'workbench-release.json');
const entry = join(root, 'dist', 'src', 'bin', 'news.js');
const switches = new Set(['--open', '--choose-port', '--desktop-shortcut', '--check']);
const requested = process.argv.slice(2);
const args = requested.filter(arg => !switches.has(arg));
const { values } = parseArgs({ args, options: { port: { type: 'string' }, db: { type: 'string' } }, strict: false });
const open = requested.includes('--open');
const choosePort = requested.includes('--choose-port');
const desktopShortcut = requested.includes('--desktop-shortcut');
const preferences = join(root, 'var', 'workbench-launch.json');
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const address = port => 'http://127.0.0.1:' + port;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major !== 24 || minor < 14 || (minor === 14 && patch < 1)) {
  fail('请安装 Node.js 24.14.1 或更高的 24.x 版本，再启动 AI Infra。当前是 ' + process.version + '。');
}
if (existsSync(release) && args.includes('--project-dev')) {
  fail('修改源码和运行测试请使用项目源码，并按开发模式文档启动。');
}
if (!existsSync(entry) || !existsSync(join(root, 'node_modules', '@earendil-works', 'pi-agent-core', 'package.json'))) {
  fail('工作台文件不完整。请重新解压安装包。使用源码时，先运行 npm ci 和 npm run build。');
}

const awardsFile = join(root, 'config', 'paper-awards.json');
const highlightsFile = join(root, 'config', 'paper-credit-highlights.json');
if (!existsSync(awardsFile) || !existsSync(highlightsFile)) {
  fail('缺少 config/paper-awards.json 或 config/paper-credit-highlights.json。请重新解压完整安装包。');
}
if (requested.includes('--check')) {
  try {
    const { loadPaperAwardCatalog, catalogAwardAuthors } = await import('../dist/src/app/paper-award-catalog.js');
    const { highlightedInstitutions } = await import('../dist/src/app/paper-credits.js');
    const awards = loadPaperAwardCatalog();
    if (!awards.length || !catalogAwardAuthors().length || !highlightedInstitutions.length) {
      fail('奖项目录或机构高亮配置缺少有效记录。');
    }
    console.log('工作台文件检查通过。论文奖项 ' + awards.length + ' 条，机构高亮匹配名称 ' + highlightedInstitutions.length + ' 个。');
  } catch (error) {
    fail('无法读取论文奖项或机构高亮配置。' + error.message);
  }
  process.exit(0);
}

function validPort(value) {
  return /^\d{1,5}$/.test(String(value)) && Number(value) >= 1 && Number(value) <= 65535;
}

let saved = {};
if (existsSync(preferences)) {
  try { saved = JSON.parse(readFileSync(preferences, 'utf8')) ?? {}; }
  catch { fail('无法读取启动配置 ' + preferences); }
}
const database = resolve(root, values.db ?? saved.database ?? 'var/news.sqlite');
const normalizedDatabase = process.platform === 'win32' ? database.replaceAll('\\', '/').toLowerCase() : database;
const requestHeaders = { 'X-Workbench-Database': createHash('sha256').update(normalizedDatabase).digest('hex') };

async function runningWorkbench(port) {
  try {
    const response = await fetch(address(port) + '/api/workbench', {
      headers: requestHeaders, redirect: 'error', signal: AbortSignal.timeout(800),
    });
    if (response.ok && response.headers.get('content-type')?.startsWith('application/json')) {
      const result = await response.json();
      return result.app === 'ai-infra' && result.sameDatabase === true;
    }
  } catch { /* The port may be free or used by another program. */ }
  return false;
}

function freePort(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', error => ['EADDRINUSE', 'EACCES'].includes(error.code) ? resolve(null) : reject(error));
    probe.listen(port, '127.0.0.1', () => {
      const available = probe.address().port;
      probe.close(() => resolve(available));
    });
  });
}

function createShortcut() {
  const command = `
    $ErrorActionPreference = 'Stop'
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $shell = New-Object -ComObject WScript.Shell
    $shortcutPath = Join-Path $desktop 'AI Infra 工作台.lnk'
    $launchArgs = '"' + $env:AI_INFRA_SHORTCUT_LAUNCHER + '" --open'
    if (Test-Path -LiteralPath $shortcutPath) {
      $existing = $shell.CreateShortcut($shortcutPath)
      if ($existing.Arguments -ne $launchArgs) {
        $shortcutPath = Join-Path $desktop ('AI Infra 工作台 (' + $env:AI_INFRA_SHORTCUT_PORT + ').lnk')
      }
    }
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $env:AI_INFRA_SHORTCUT_NODE
    $shortcut.Arguments = $launchArgs
    $shortcut.WorkingDirectory = $env:AI_INFRA_SHORTCUT_ROOT
    $shortcut.Save()
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    env: { ...process.env, AI_INFRA_SHORTCUT_LAUNCHER: fileURLToPath(import.meta.url), AI_INFRA_SHORTCUT_NODE: process.execPath,
      AI_INFRA_SHORTCUT_ROOT: root, AI_INFRA_SHORTCUT_PORT: String(port) },
    windowsHide: true, stdio: 'pipe',
  });
}

let port = values.port ?? saved.port;
let reuse = validPort(port) && await runningWorkbench(port);
let occupied = validPort(port) && !reuse && !await freePort(Number(port));
let remember = desktopShortcut;
if (values.port !== undefined && !validPort(values.port)) fail('端口必须是 1 到 65535 之间的整数。');
if (values.port === undefined && (choosePort || !validPort(port) || occupied)) {
  if (!interactive) fail('请用 --port 指定可用端口，或在终端中运行安装脚本。');
  if (occupied) console.log('端口 ' + port + ' 已被占用。请输入新的端口。');
  let recommended = 4317;
  for (; recommended < 4349; recommended++) {
    if (await freePort(recommended)) break;
  }
  recommended = await freePort(recommended) ?? await freePort(0);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const choice = (await prompt.question('工作台端口（回车使用推荐端口 ' + recommended + '，也可直接输入其他端口）：')).trim();
      port = choice || recommended;
      if (!validPort(port)) {
        console.log('请输入 1 到 65535 之间的整数。');
        continue;
      }
      reuse = await runningWorkbench(port);
      if (reuse || await freePort(Number(port))) break;
      console.log('端口 ' + port + ' 已被占用，请输入其他端口。');
    }
  } finally { prompt.close(); }
  occupied = false;
  remember = true;
}
if (occupied) fail('端口 ' + port + ' 已被占用。请关闭占用程序或用 --port 指定其他端口。');

const envFile = join(root, '.env');
const nodeOptions = existsSync(envFile) ? ['--env-file=' + envFile] : [];
if (!reuse) {
  const child = spawn(process.execPath, [...nodeOptions, entry, 'serve', ...args,
    ...(values.port === undefined ? ['--port', String(port)] : []),
    ...(values.db === undefined ? ['--db', database] : [])], {
    cwd: root, detached: open, stdio: open ? 'ignore' : 'inherit', windowsHide: open,
  });
  child.once('error', error => fail('工作台启动失败。' + error.message));
  child.once('exit', (code, signal) => { process.exitCode = signal === 'SIGINT' ? 0 : code ?? 1; });
  if (open || remember) {
    for (let attempt = 0; attempt < 48 && !reuse && child.exitCode === null; attempt++) {
      reuse = await runningWorkbench(port);
      if (!reuse) await delay(250);
    }
    if (!reuse) fail('无法在端口 ' + port + ' 启动工作台。请检查端口占用和数据库。');
  }
  if (open) child.unref();
} else {
  console.log('工作台已启动 ' + address(port) + (args.includes('--setup') ? '/configure?tab=setup' : '/inbox'));
}

if (remember) {
  mkdirSync(join(root, 'var'), { recursive: true });
  const localPath = relative(root, database);
  writeFileSync(preferences, JSON.stringify({ port: Number(port), database: isAbsolute(localPath) || localPath.startsWith('..') ? database : localPath }) + '\n');
  if (process.platform === 'win32') {
    try { createShortcut(); }
    catch { console.error('未能创建桌面快捷方式。可运行 install.cmd --open 打开工作台。'); }
  }
}
if (open) {
  const url = address(port) + (args.includes('--setup') ? '/configure?tab=setup' : '/inbox');
  const [command, ...browserArgs] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  console.log(url);
  const browser = spawn(command, browserArgs, { stdio: 'ignore', windowsHide: true });
  browser.on('error', () => console.error('无法自动打开浏览器，请访问上面的地址。'));
}
