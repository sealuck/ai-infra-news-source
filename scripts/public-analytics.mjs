import assert from 'node:assert/strict';

const hours = `hours: rumPageloadEventsAdaptiveGroups(limit: 200, orderBy: [datetimeHour_ASC],
        filter: { siteTag: $site, requestHost: $host, requestPath_like: $reader, datetime_geq: $start, datetime_lt: $end }) {
        dimensions { datetimeHour }
        count
        sum { visits }
      }`;

function statsQuery(includeHours) {
  return `query ReaderStats($account: String!, $site: String!, $host: String!, $start: Time!, $end: Time!, $papers: String!${includeHours ? ', $reader: String!' : ''}) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      ${includeHours ? hours : ''}
      paths: rumPageloadEventsAdaptiveGroups(limit: 1000, orderBy: [count_DESC],
        filter: { siteTag: $site, requestHost: $host, requestPath_like: $papers, datetime_geq: $start, datetime_lt: $end }) {
        dimensions { requestPath }
        count
      }
    }
  }
}`;
}

const day = 86_400_000;
const offset = 8 * 3_600_000;

async function queryAnalytics(request, key, variables) {
  const includeHours = Boolean(variables.reader);
  const response = await request('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: statsQuery(includeHours), variables }), redirect: 'manual', signal: AbortSignal.timeout(20_000),
  });
  assert(response.ok, 'Cloudflare Analytics returned HTTP ' + response.status);
  const result = await response.json();
  assert(!result.errors?.length, 'Cloudflare Analytics query failed. Check the account, site tag and Account Analytics read permission.');
  const accountData = result.data?.viewer?.accounts?.[0];
  assert(Array.isArray(accountData?.paths) && (!includeHours || Array.isArray(accountData.hours)),
    'Missing Cloudflare Analytics data');
  return accountData;
}

function paperViews(base, paths) {
  return paths.flatMap(row => {
    const path = row.dimensions?.requestPath;
    const suffix = typeof path === 'string' && path.startsWith(base) ? path.slice(base.length) : '';
    const match = /^events\/arxiv-(\d{4}\.\d{4,5})(?:\/index\.html|\/*)$/.exec(suffix);
    if (!match) return [];
    assert(Number.isSafeInteger(row.count) && row.count >= 0, 'Invalid paper analytics count');
    return row.count > 0 ? [{ path: base + 'events/arxiv-' + match[1] + '/', views: row.count }] : [];
  });
}

export async function fetchPublicAnalytics(base, env = process.env, request = fetch, now = new Date()) {
  const key = env.CLOUDFLARE_ANALYTICS_API_TOKEN?.trim();
  if (!key) return null;
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const site = env.CLOUDFLARE_WEB_ANALYTICS_SITE_TAG?.trim();
  assert(/^[a-f\d]{32}$/i.test(account ?? '') && /^[a-f\d]{32}$/i.test(site ?? ''), 'Configure the Cloudflare account ID and Web Analytics site tag');
  const first = Math.floor((now.valueOf() + offset) / day) * day - 6 * day;
  const period = { account, site, host: 'sealuck.github.io', start: new Date(first - offset).toISOString(), end: now.toISOString() };
  const reader = base + '%';
  const accountData = await queryAnalytics(request, key, { ...period, reader, papers: base + 'events/arxiv-%' });
  const daily = new Map(Array.from({ length: 7 }, (_, index) => {
    const date = new Date(first + index * day).toISOString().slice(0, 10);
    return [date, { date, visits: 0, views: 0 }];
  }));
  for (const row of accountData.hours) {
    const hour = Date.parse(row.dimensions?.datetimeHour);
    const metrics = Number.isFinite(hour) && daily.get(new Date(hour + offset).toISOString().slice(0, 10));
    assert(metrics && Number.isSafeInteger(row.count) && row.count >= 0 && Number.isSafeInteger(row.sum?.visits) && row.sum.visits >= 0,
      'Invalid hourly Cloudflare Analytics data');
    metrics.visits += row.sum.visits;
    metrics.views += row.count;
  }
  let papers = paperViews(base, accountData.paths);
  if (!papers.length && [...daily.values()].some(row => row.views > 0)) {
    // Cloudflare can return an empty set for the narrow path filter while the site still has paper views.
    const { paths } = await queryAnalytics(request, key, { ...period, papers: reader });
    papers = paperViews(base, paths);
  }
  return { updatedAt: now.toISOString(), daily: [...daily.values()], papers };
}
