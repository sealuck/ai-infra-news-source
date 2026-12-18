import { parentPort, workerData } from 'node:worker_threads';
import { getDocument } from 'unpdf/pdfjs';

// Decode the text layer off the server thread. Never execute document actions,
// load remote resources, render images or read any subsequent pages.
export type FirstPage = { stamp?: string; lines: string[]; notes: string[] };
type Part = { text: string; x: number; y: number; width: number; size: number };

function rows(parts: Part[]) {
  const lines: Part[][] = [];
  for (const part of parts.sort((a, b) => b.y - a.y)) {
    const line = lines.at(-1);
    if (line && line[0].y - part.y <= Math.min(5, Math.max(line[0].size, part.size) * 0.48)) line.push(part);
    else lines.push([part]);
  }
  return lines.map(line => line.sort((a, b) => a.x - b.x).map((part, index) => {
    const left = line[index - 1];
    const gap = left ? part.x - left.x - left.width : 0;
    return (gap > 15 ? ' | ' : gap > 1 ? ' ' : '') + part.text;
  }).join('').normalize('NFKC').replace(/\s+/g, ' ').trim());
}

async function firstPage(data: Uint8Array): Promise<FirstPage> {
  const doc = await getDocument({ data, verbosity: 0, useWorkerFetch: false, disableFontFace: true }).promise;
  try {
    const page = await doc.getPage(1);
    const { items } = await page.getTextContent();
    const [x, y, right, top] = page.view;
    const parts: Part[] = [];
    let stamp = '';
    for (const item of items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const [a, b, , , x, y] = item.transform;
      if (Math.abs(b) > Math.abs(a)) stamp += item.str;
      else parts.push({ text: item.str, x, y, width: item.width, size: item.height });
    }
    // ICML-style footnotes often share a baseline with text in the other column.
    const foot = parts.filter(p => p.y < y + (top - y) * 0.32 && p.size < 10);
    const middle = (right + x) / 2;
    return {
      stamp: /arxiv:\s*(\d{4}\.\d{4,5}v\d+)/i.exec(stamp)?.[1],
      lines: rows(parts).slice(0, 36),
      notes: [...rows(foot.filter(p => p.x < middle)), ...rows(foot.filter(p => p.x >= middle))],
    };
  } finally {
    await doc.loadingTask.destroy();
  }
}

if (parentPort && workerData instanceof Uint8Array) parentPort.postMessage(await firstPage(workerData));
