// Shared like counter for the Little Lists pages.
// Each browser has a random id, kept in a Redis set per list, so one browser counts once.
// Needs a Redis database connected to this Vercel project (Storage tab). Works with
// the Redis integration (REDIS_URL) and with Upstash (KV_REST_API_URL and token).
import { createHash } from 'node:crypto';
import { createClient } from 'redis';

const LISTS = new Set(['skier']);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CHANGES_PER_HOUR = 60; // per network address

// Vercel may put a custom prefix in front of these names (STORAGE_KV_REST_API_URL, say),
// so match on the ending and take the token that shares the same prefix.
function database() {
  for (const base of ['KV_REST_API_', 'UPSTASH_REDIS_REST_']) {
    for (const name of Object.keys(process.env).sort((a, b) => a.length - b.length)) {
      if (!name.endsWith(`${base}URL`)) continue;
      const url = process.env[name];
      const token = process.env[name.replace(/URL$/, 'TOKEN')];
      if (url && token) return { url, token };
    }
  }
  const direct = Object.keys(process.env).find((n) => n.endsWith('REDIS_URL') && /^rediss?:/.test(process.env[n]));
  return direct ? { direct: process.env[direct] } : null;
}

// One connection, kept open between requests while this function stays warm.
let opening;
function connection(url) {
  if (!opening) {
    const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 4000, reconnectStrategy: false } });
    client.on('error', (e) => console.error('Redis connection:', e.message));
    const mine = client.connect();
    client.on('end', () => { if (opening === mine) opening = undefined; });
    mine.catch(() => { if (opening === mine) opening = undefined; });
    opening = mine;
  }
  return opening;
}

async function overConnection(url, commands) {
  let timer;
  const work = connection(url).then((c) => Promise.all(commands.map((x) => c.sendCommand(x.map(String)))));
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('Redis timed out')), 4000); });
  try {
    return await Promise.race([work, late]);
  } catch (e) {
    work.catch(() => {});
    // The kept connection may have gone stale: close it so the next try opens a new one.
    const old = opening;
    opening = undefined;
    old?.then((c) => c.destroy()).catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function redis({ url, token, direct }, commands) {
  if (direct) {
    return overConnection(direct, commands).catch(() => overConnection(direct, commands));
  }
  const r = await fetch(`${url.replace(/\/$/, '')}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) throw new Error(`Redis answered ${r.status}`);
  const out = await r.json();
  const failed = out.find((x) => x.error);
  if (failed) throw new Error(failed.error);
  return out.map((x) => x.result);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const list = req.query.list;
  if (typeof list !== 'string' || !LISTS.has(list)) return res.status(400).json({ error: 'Unknown list' });
  const db = database();
  if (!db) {
    return res.status(503).json({ error: 'Counter not connected' });
  }
  // Preview deployments keep their own count, so testing never changes the real one.
  const key = `likes:${process.env.VERCEL_ENV || 'development'}:${list}`;

  try {
    if (req.method === 'GET') {
      const [count] = await redis(db, [['SCARD', key]]);
      return res.status(200).json({ count, store: db.direct ? 'redis' : 'upstash' });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    let body;
    try { body = req.body; } catch { body = null; }
    const { action, id } = body || {};
    if (!['like', 'unlike'].includes(action) || typeof id !== 'string' || !ID.test(id)) {
      return res.status(400).json({ error: 'Bad request' });
    }
    // The address is only kept scrambled, and only for an hour.
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const limit = `likes:limit:${createHash('sha256').update(ip + (db.token || db.direct)).digest('hex').slice(0, 24)}`;
    const [, used] = await redis(db, [['SET', limit, 0, 'EX', 3600, 'NX'], ['INCR', limit]]);
    if (used > MAX_CHANGES_PER_HOUR) return res.status(429).json({ error: 'Too many changes' });

    const [, count] = await redis(db, [[action === 'like' ? 'SADD' : 'SREM', key, id], ['SCARD', key]]);
    return res.status(200).json({ count });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'Counter unavailable' });
  }
}
