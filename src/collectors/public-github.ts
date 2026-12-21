import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readHtml, SourceHttpError } from './arxiv.js';

const exec = promisify(execFile);
// GitHub's public metadata, README files and published reader only. The
// Windows fallback uses system network settings and no API credentials.
export async function publicGitHub(address: string, signal: AbortSignal) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
    !(/^[a-z0-9-]+\.github\.io$/.test(url.hostname) && url.pathname.startsWith('/ai-infra-news/')
      || url.hostname === 'api.github.com' && /^\/(?:search\/repositories$|repos\/[\w-]+\/[\w.-]+\/readme$)/.test(url.pathname)
      || url.hostname === 'raw.githubusercontent.com' && /^\/[\w-]+\/[\w.-]+\/HEAD\/README\.md$/.test(url.pathname)))
    throw Error('非公开仓库或站点地址');
  try {
    const budget = AbortSignal.any([signal,AbortSignal.timeout(4500)]);
    if (url.hostname === 'api.github.com' && url.pathname.startsWith('/repos/')) {
      // A link supplied by a third party must never resolve to a private README.
      const res = await fetch(url,{signal:budget,redirect:'error'});
      if (!res.ok) throw new SourceHttpError(res.status,url.origin,res.headers.get('Retry-After'));
      return await res.text();
    }
    return await readHtml(address,budget);
  } catch (e) {
    if (process.platform !== 'win32' || e instanceof SourceHttpError || signal.aborted) throw e;
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    'try { $r=Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 8 -Uri $env:AI_INFRA_PUBLIC_URL',
    '[Console]::Write([Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray())) }',
    'catch { [Console]::Error.Write($_.Exception.Message); if ($_.Exception.Response) { exit [int]$_.Exception.Response.StatusCode } else { exit 1 } }',
  ].join('\n');
  try {
    const { stdout } = await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',script], {
      windowsHide:true, timeout:10000, signal, maxBuffer:4*1024*1024,
      env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,USERPROFILE:process.env.USERPROFILE,LOCALAPPDATA:process.env.LOCALAPPDATA,AI_INFRA_PUBLIC_URL:url.href},
    });
    return stdout;
  } catch (e) {
    if (e instanceof Error && 'code' in e && typeof e.code === 'number' && e.code >= 400 && e.code <= 599)
      throw new SourceHttpError(e.code,url.origin,null);
    throw e;
  }
}
