// Shared like counter for the Little Lists pages.
// Each browser has a random id, kept in a Redis set per list, so one browser counts once.
// Needs the Upstash Redis integration connected to this Vercel project (Storage tab).
import { createHash } from 'node:crypto';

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
  return null;
}

async function redis({ url, token }, commands) {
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
    // Says only which kind of database is attached, never a name or value.
    const has = (end) => Object.keys(process.env).some((n) => n.endsWith(end));
    const attached = ['REDIS_URL', 'KV_URL', 'SUPABASE_URL', 'POSTGRES_URL'].filter(has);
    return res.status(503).json({ error: 'Counter not connected', attached });
  }
  // Preview deployments keep their own count, so testing never changes the real one.
  const key = `likes:${process.env.VERCEL_ENV || 'development'}:${list}`;

  try {
    if (req.method === 'GET') {
      const [count] = await redis(db, [['SCARD', key]]);
      return res.status(200).json({ count });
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
    const limit = `likes:limit:${createHash('sha256').update(ip + db.token).digest('hex').slice(0, 24)}`;
    const [, used] = await redis(db, [['SET', limit, 0, 'EX', 3600, 'NX'], ['INCR', limit]]);
    if (used > MAX_CHANGES_PER_HOUR) return res.status(429).json({ error: 'Too many changes' });

    const [, count] = await redis(db, [[action === 'like' ? 'SADD' : 'SREM', key, id], ['SCARD', key]]);
    return res.status(200).json({ count });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'Counter unavailable' });
  }
}
