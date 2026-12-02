import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { root } from '../db/connection.js';
import { createReviewServer } from '../web/server.js';

const koyebHost = process.env.KOYEB_PUBLIC_DOMAIN?.trim().toLowerCase();
assert(!koyebHost || /^[a-z0-9][a-z0-9.-]*\.koyeb\.app$/.test(koyebHost), 'Invalid Koyeb public hostname');
const northflankHosts = process.env.NF_HOSTS?.split(',').map(host => host.trim().toLowerCase()) ?? [];
const northflankHost = northflankHosts.find(host => /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+code\.run$/.test(host));
const publicHost = koyebHost || northflankHost;
const port = Number(process.env.PORT ?? 4330);
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid HTTP port');
const db = new DatabaseSync(join(root, 'data', 'public.sqlite'), { readOnly: true });
const server = createReviewServer(db, port, { readOnly: true, publicHost });
server.listen(port, publicHost ? '0.0.0.0' : '127.0.0.1', () => process.stdout.write('Public reading service listening on ' + port + '\n'));
server.once('close', () => db.close());
process.once('SIGTERM', () => server.close());
