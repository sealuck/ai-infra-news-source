import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const pkg = readJson(join(root, 'package.json'));
const lock = readJson(join(root, 'package-lock.json'));
const npm = process.env.npm_execpath;
assert(npm, '请通过 npm run package:workbench 执行构建。');

const { values } = parseArgs({ options: { 'output-dir': { type: 'string' } } });
const resultDir = resolve(root, values['output-dir'] ?? 'var/install-release');
mkdirSync(resultDir, { recursive: true });
const temp = mkdtempSync(join(resultDir, 'build-'));
const name = 'ai-infra-workbench-' + pkg.version;
const stage = join(temp, name);
const archive = join(temp, name + '.zip');

function include(path, target = path) {
  const destination = join(stage, target);
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(join(root, path), destination);
}

function files(path, visit) {
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    const stat = lstatSync(child);
    assert(!stat.isSymbolicLink(), '安装包包含符号链接：' + relative(stage, child));
    if (stat.isDirectory()) files(child, visit);
    else {
      assert(stat.isFile(), '安装包包含非常规文件：' + relative(stage, child));
      visit(child, stat.size);
    }
  }
}

function includeFiles(directory, extension) {
  for (const item of readdirSync(join(root, directory), { withFileTypes: true })) {
    if (item.isFile() && item.name.endsWith(extension) && !item.name.startsWith('.')) include(join(directory, item.name));
  }
}

try {
  mkdirSync(stage);
  include('package.json');
  include('package-lock.json');
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'],
    { cwd: stage, stdio: 'inherit' });

  const dependencies = [];
  for (const [path, requirement] of Object.entries(lock.packages)) {
    if (!path || requirement.dev) continue;
    assert(!requirement.os && !requirement.cpu && !requirement.libc && !requirement.link,
      '安装包有与平台绑定的依赖：' + path);
    assert(!requirement.hasInstallScript || (path === 'node_modules/protobufjs' && requirement.version === '7.6.6'),
      '新依赖包含安装脚本，请先验证可直接运行：' + path);
    const manifest = readJson(join(stage, path, 'package.json'));
    assert.equal(manifest.version, requirement.version, '依赖版本和锁文件不一致：' + path);
    dependencies.push({ path, name: manifest.name, version: manifest.version });
  }
  files(join(stage, 'node_modules'), path => {
    assert(!/\.(?:node|dll|exe|so|dylib)$/i.test(path), '安装包包含原生二进制：' + relative(stage, path));
  });

  const compiled = join(temp, 'compiled');
  execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'tsconfig.json'),
    '--outDir', compiled], { cwd: root, stdio: 'inherit' });
  mkdirSync(join(stage, 'dist'));
  cpSync(join(compiled, 'src'), join(stage, 'dist', 'src'), { recursive: true });
  cpSync(join(compiled, 'public'), join(stage, 'dist', 'public'), { recursive: true });
  for (const file of ['arxiv-category-taxonomy', 'author-profiles', 'daily-assessment.schema', 'news-policy', 'paper-awards', 'paper-credit-highlights', 'paper-interests', 'queries',
    'source-presentation', 'topics', 'tracked-repositories', 'watch-proposals', 'watchlist.seed']) {
    include('config/' + file + '.json');
  }
  includeFiles('src/db/migrations', '.sql');
  includeFiles('prompts', '.md');
  includeFiles('docs', '.md');
  for (const file of ['README.md', 'LICENSE', 'NOTICE', '.env.example', 'install.cmd', 'install.sh', 'scripts/start-workbench.mjs',
    'run-daily-news.cmd', 'run-daily-news.ps1', 'scripts/restore-edition-coverage.mjs',
    'scripts/import-paper-awards.mjs', 'scripts/paper-award-matching.mjs', 'scripts/annual-paper-awards.mjs',
    'scripts/daily-setup.mjs', 'scripts/preview-pages.mjs', 'scripts/publish-pages.mjs', 'scripts/pages-preview-client.js',
    'scripts/public-analytics.mjs', 'scripts/analytics-client.js', 'scripts/award-coverage.mjs']) include(file);
  include('docs/install.md', 'INSTALL.md');
  include('examples/pages.yml');
  include('docs/dependencies.md', 'DEPENDENCIES.md');
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    name: pkg.name, version: pkg.version, private: true, license: pkg.license, type: pkg.type,
    engines: { node: '>=24.14.1 <25' }, dependencies: pkg.dependencies,
    scripts: {
      'awards:update': 'node dist/src/app/award-updates.js',
      'daily:setup': pkg.scripts['daily:setup'], 'daily:run': pkg.scripts['daily:run'],
      'export:pages': 'node scripts/preview-pages.mjs --build-only',
      'preview:pages': pkg.scripts['preview:pages'],
    },
  }, null, 2) + '\n');
  const dataFiles = ['config/paper-awards.json', 'config/paper-credit-highlights.json'];
  const catalogue = readJson(join(stage, dataFiles[0]));
  assert(Array.isArray(catalogue) && catalogue.length > 0 && catalogue.every(row =>
    Number.isInteger(row.year) && row.venue && row.title && row.award && URL.parse(row.sourceUrl)?.protocol === 'https:'),
  '论文奖项目录为空或缺少有效来源。');
  const paperAwards = {
    records: catalogue.length,
    years: [...new Set(catalogue.map(row => row.year))].sort((a, b) => a - b),
    venues: [...new Set(catalogue.map(row => row.venue))].sort(),
    recordsWithMatchedAuthors: catalogue.filter(row => row.matchedAuthors?.length).length,
  };
  const data = Object.fromEntries(dataFiles.map(path => [path, {
    sha256: createHash('sha256').update(readFileSync(join(stage, path))).digest('hex'),
  }]));
  writeFileSync(join(stage, 'workbench-release.json'),
    JSON.stringify({ version: pkg.version, dependencies, paperAwards, data }, null, 2) + '\n');
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/start-workbench.mjs', '--check'],
    { cwd: stage, stdio: 'inherit' });
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/src/bin/news.js', 'workbench-location'],
    { cwd: stage });
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    'await import("./dist/src/web/server.js"); await import("./dist/src/app/project-agent.js"); await import("./scripts/annual-paper-awards.mjs");'],
    { cwd: stage, stdio: 'inherit' });

  let uncompressed = 0;
  files(stage, (path, size) => {
    const parts = relative(stage, path).split(sep);
    if (parts[0] !== 'node_modules' && relative(stage, path) !== '.env.example') {
      assert(!parts.some(part => /^\.env(?:\.|$)|\.(?:sqlite3?|db|pfx|pem|key)(?:-|$)|\.model-settings\.json$/i.test(part)),
        '安装包包含本机数据：' + relative(stage, path));
    }
    uncompressed += size;
  });
  if (process.platform === 'win32') {
    execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', archive, '-C', temp, name], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-q', '-r', archive, name], { cwd: temp, stdio: 'inherit' });
  }
  const destination = join(resultDir, name + '.zip');
  renameSync(archive, destination);
  console.log(JSON.stringify({ path: destination, compressedBytes: lstatSync(destination).size, uncompressedBytes: uncompressed,
    runtimePackages: dependencies.length }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
