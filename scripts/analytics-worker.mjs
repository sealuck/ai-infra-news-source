import { fetchPublicAnalytics } from './public-analytics.mjs';

const base = '/ai-infra-news/';
const key = 'reader-stats';

export default {
  async scheduled(_event, env) {
    const snapshot = await fetchPublicAnalytics(base, env);
    if (!snapshot) throw new Error('Missing Cloudflare Analytics read token');
    await env.READER_STATS.put(key, JSON.stringify(snapshot));
  },

  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/stats.json') return new Response(null, { status: 404 });
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    const snapshot = await env.READER_STATS.get(key);
    if (!snapshot) return new Response(null, { status: 503 });
    return new Response(snapshot, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  },
};
