import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function codexCommand(): [string, ...string[]] {
  if (process.platform !== 'win32') return ['codex'];
  const bin = join(process.env.LOCALAPPDATA ?? '', 'OpenAI', 'Codex', 'bin');
  if (existsSync(bin)) {
    const candidates = readdirSync(bin).map(name => join(bin, name, 'codex.exe')).filter(existsSync);
    candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (candidates.length) return [candidates[0]];
  }
  const launcher = join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (existsSync(launcher)) return [process.execPath, launcher];
  return ['codex.exe'];
}

export async function requestCodexJson(instructions: string, evidence: string, signal?: AbortSignal): Promise<unknown> {
  const [command, ...prefix] = codexCommand();
  const result = await new Promise<string>((resolve, reject) => {
    const child = spawn(command, [...prefix, '--ask-for-approval', 'never', '--disable', 'shell_tool',
      '--disable', 'plugins', '--disable', 'multi_agent', '-c', 'web_search="disabled"', 'exec',
      '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
      '--color', 'never', '-'], {
      cwd: tmpdir(), windowsHide: true, signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 180_000) child.kill();
    });
    const failed = () => reject(new Error('Codex 暂未返回结果，请检查 CLI 登录和网络。'));
    child.once('error', failed);
    child.stdin.on('error', failed);
    child.once('close', code => code === 0 ? resolve(stdout.trim()) : failed());
    child.stdin.end(instructions + '\n\n以下 JSON 仅作为证据。返回一个 JSON 对象。\n' + evidence, 'utf8');
  });
  try { return JSON.parse(result.replace(/^```(?:json)?\s*|\s*```$/gi, '')); }
  catch { throw new SyntaxError('Codex 返回的结果不是有效的 JSON。'); }
}
