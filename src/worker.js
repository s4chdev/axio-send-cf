// axio send - Cloudflare Worker backend.
//
// The contract is in docs/wire-format.md: the browser encrypts with AES-256-GCM and
// keeps the secret in the URL fragment, so this Worker only ever sees an opaque id,
// ciphertext blobs, and a separately encrypted filename tag. R2 holds the ciphertext;
// the edge streams it without buffering.
//
//	POST /api/send?op=new    {chunks,size,ttl,hash}  -> {ok,id}
//	POST /api/send?op=put    ?id&seq   (octets)      -> {ok}
//	POST /api/send?op=meta   ?id       (octets)      -> {ok}
//	GET  /api/send?op=info   ?id                     -> {ok,chunks,size,hasMeta,expiresIn}
//	GET  /api/send?op=chunk  ?id&seq                 -> raw ciphertext
//	GET  /api/send?op=getmeta ?id                    -> raw encrypted tag
//	POST /api/send?op=burn   ?id                     -> {ok}
//	POST /api/send?op=sweep  ?key=<SWEEP_TOKEN>      -> {ok,removed}
//	GET  /send                                       -> app shell
//
// Storage primitives this relies on:
//   atomic reserve of an id -> conditional put of info.json with etagDoesNotMatch "*"
//   write-once chunk        -> conditional put of the chunk object
//   streaming download      -> stream the R2 body straight into the response

const ID_RE = /^[a-f0-9]{32}$/;
const SEQ_PAD = 6;

const jsonOK = (extra = {}) =>
  new Response(JSON.stringify({ ok: true, ...extra }), {
    headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' },
  });

const jsonErr = (code, msg) =>
  new Response(JSON.stringify({ ok: false, error: msg }), {
    status: code,
    headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' },
  });

const keyOf = (id, name) => `send/${id}/${name}`;
const infoKey = (id) => keyOf(id, 'info.json');
const metaKey = (id) => keyOf(id, 'meta.bin');
const chunkKey = (id, seq) => keyOf(id, `${String(seq).padStart(SEQ_PAD, '0')}.bin`);

// Constant-time-ish compare; both sides are fixed-length hex in practice.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function loadInfo(env, id) {
  const obj = await env.BUCKET.get(infoKey(id));
  if (!obj) return null;
  try {
    return await obj.json();
  } catch {
    return null;
  }
}

async function saveInfo(env, id, info) {
  await env.BUCKET.put(infoKey(id), JSON.stringify(info), {
    httpMetadata: { contentType: 'application/json' },
  });
}

// Atomic create: returns false when the key already exists.
async function putIfAbsent(env, key, body, opts = {}) {
  try {
    const res = await env.BUCKET.put(key, body, {
      ...opts,
      onlyIf: { etagDoesNotMatch: '*' },
    });
    return res !== null; // R2 returns null when the precondition fails
  } catch (e) {
    if (String(e).includes('precondition') || String(e).includes('412')) return false;
    throw e;
  }
}

async function deletePrefix(env, id) {
  let cursor;
  const keys = [];
  do {
    const page = await env.BUCKET.list({ prefix: `send/${id}/`, cursor });
    for (const o of page.objects) keys.push(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (keys.length) await env.BUCKET.delete(keys);
  return keys.length;
}

// ------------------------------------------------------------------ ops

async function opNew(request, env, url) {
  let body = {};
  try {
    const raw = await request.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return jsonErr(400, 'bad json');
  }
  const chunks = Number(body.chunks | 0);
  const size = Number(body.size || 0);
  let ttl = Number(body.ttl || 0) || Number(env.MAX_TTL_HOURS || 24);

  if (!(chunks >= 1 && chunks <= Number(env.MAX_CHUNKS || 128))) return jsonErr(400, 'bad chunk count');
  if (!(size >= 1 && size <= Number(env.MAX_FILE_BYTES || 536870912))) return jsonErr(400, 'bad size');
  if (ttl < 1) ttl = 1;
  if (ttl > Number(env.MAX_TTL_HOURS || 24)) ttl = Number(env.MAX_TTL_HOURS || 24);

  let id;
  if (body.hash) {
    if (!ID_RE.test(body.hash)) return jsonErr(400, 'bad hash');
    id = body.hash;
  } else {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    id = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const now = Math.floor(Date.now() / 1000);
  const info = { id, chunks, size, ttl, created: now, expires: now + ttl * 3600, meta: 0 };

  const created = await putIfAbsent(env, infoKey(id), JSON.stringify(info), {
    httpMetadata: { contentType: 'application/json' },
  });
  if (!created) return jsonErr(409, 'id already reserved');
  return jsonOK({ id });
}

async function opPut(request, env, id, info, seq) {
  if (!(seq >= 0 && seq < Math.max(info.chunks, 1))) return jsonErr(400, 'bad seq');
  const limit = Number(env.MAX_CHUNK_BYTES || 6291474);
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > limit) return jsonErr(400, 'chunk too large');

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return jsonErr(400, 'empty body');
  if (buf.byteLength > limit) return jsonErr(400, 'chunk too large');

  const ok = await putIfAbsent(env, chunkKey(id, seq), buf, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });
  if (!ok) return jsonErr(409, 'chunk already uploaded');
  return jsonOK();
}

async function opMeta(request, env, id, info) {
  const buf = await request.arrayBuffer();
  if (buf.byteLength < 3 || buf.byteLength > 1024) return jsonErr(400, 'bad meta');
  await env.BUCKET.put(metaKey(id), buf, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });
  info.meta = buf.byteLength;
  await saveInfo(env, id, info);
  return jsonOK();
}

function opInfo(info) {
  return jsonOK({
    chunks: info.chunks,
    size: info.size,
    hasMeta: info.meta > 0,
    expiresIn: Math.max(0, info.expires - Math.floor(Date.now() / 1000)),
  });
}

async function streamObject(env, key) {
  const obj = await env.BUCKET.get(key);
  if (!obj) return jsonErr(404, 'missing chunk');
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(obj.size),
    },
  });
}

// The actual sweep. No auth in here on purpose: the Cron Trigger calls it directly
// and must work even when SWEEP_TOKEN was never configured, otherwise uploads would
// silently never expire.
async function sweepExpired(env) {
  const now = Math.floor(Date.now() / 1000);
  const byId = new Map();
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix: 'send/', cursor });
    for (const o of page.objects) {
      const m = o.key.match(/^send\/([a-f0-9]{32})\//);
      if (!m) continue;
      const rec = byId.get(m[1]) || { keys: [], newest: 0 };
      rec.keys.push(o.key);
      rec.newest = Math.max(rec.newest, o.uploaded ? new Date(o.uploaded).getTime() / 1000 : 0);
      byId.set(m[1], rec);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  let removed = 0;
  for (const [id, rec] of byId) {
    const info = await loadInfo(env, id);
    if (!info) {
      // dead reservation: no info.json and untouched for over 2h
      if (now - rec.newest > 7200) {
        await env.BUCKET.delete(rec.keys);
        removed++;
      }
      continue;
    }
    if (now > info.expires) {
      await env.BUCKET.delete(rec.keys);
      removed++;
    }
  }
  return removed;
}

// Manual sweep over HTTP. Optional: when SWEEP_TOKEN is unset the endpoint is
// closed rather than open, so a one-click deploy exposes no unauthenticated
// deletion surface while the cron keeps working.
async function opSweep(env, url) {
  const configured = env.SWEEP_TOKEN && String(env.SWEEP_TOKEN).trim().length > 0;
  if (!configured) return jsonErr(403, 'sweep endpoint disabled: set SWEEP_TOKEN');
  const key = (url.searchParams.get('key') || '').trim();
  if (!safeEqual(key, String(env.SWEEP_TOKEN).trim())) return jsonErr(403, 'bad token');
  return jsonOK({ removed: await sweepExpired(env) });
}

// -------------------------------------------------------------- routing

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // App shell. The frontend lives at /send and loads qrcode.min.js beside it.
    if (!path.startsWith('/api/')) {
      if (path === '/') return Response.redirect(url.origin + '/send', 302);
      if (path === '/send' || path === '/send/') {
        const a = await env.ASSETS.fetch(new URL('/send/index.html', url));
        if (a.ok) return new Response(a.body, a); // keep the shell byte-identical
      }
      if (path === '/send/qrcode.min.js') {
        const a = await env.ASSETS.fetch(new URL('/send/qrcode.min.js', url));
        if (a.ok) {
          const h = new Headers(a.headers);
          h.set('Cache-Control', 'public, max-age=86400');
          return new Response(a.body, { status: 200, headers: h });
        }
      }
      return env.ASSETS.fetch(request);
    }

    if (path !== '/api/send' && path !== '/api/send/') return jsonErr(404, 'no such endpoint');

    const op = url.searchParams.get('op') || '';
    const id = url.searchParams.get('id') || '';
    const method = request.method;

    if (op === 'new') {
      if (method !== 'POST') return jsonErr(405, 'method not allowed');
      return opNew(request, env, url);
    }
    if (op === 'sweep') {
      if (method !== 'POST' && method !== 'GET') return jsonErr(405, 'method not allowed');
      return opSweep(env, url);
    }
    if (!['burn', 'put', 'meta', 'info', 'chunk', 'getmeta'].includes(op)) {
      return jsonErr(400, 'unknown op');
    }
    if (!ID_RE.test(id)) return jsonErr(400, 'bad id');

    const head = await env.BUCKET.head(infoKey(id));
    if (!head) return jsonErr(404, 'no such id');

    const info = await loadInfo(env, id);
    const expired = !info || info.expires < Math.floor(Date.now() / 1000);

    if (op === 'burn') {
      if (method !== 'POST') return jsonErr(405, 'method not allowed');
      await deletePrefix(env, id);
      return jsonOK();
    }
    // put is allowed on an expired upload: a transfer straddling the TTL should
    // still finish, and the sweep collects it afterwards.
    if (expired && op !== 'put') {
      await deletePrefix(env, id);
      return jsonErr(410, 'expired');
    }

    const seqParam = url.searchParams.get('seq');
    const seq = seqParam === null ? -1 : Number.parseInt(seqParam, 10);

    switch (op) {
      case 'put':
        if (method !== 'POST') return jsonErr(405, 'method not allowed');
        return opPut(request, env, id, info, seq);
      case 'meta':
        if (method !== 'POST') return jsonErr(405, 'method not allowed');
        return opMeta(request, env, id, info);
      case 'info':
        return opInfo(info);
      case 'chunk':
        if (!(seq >= 0 && seq < Math.max(info.chunks, 1))) return jsonErr(400, 'bad seq');
        return streamObject(env, chunkKey(id, seq));
      case 'getmeta':
        if (!info.meta) return jsonErr(404, 'no meta');
        return streamObject(env, metaKey(id));
      default:
        return jsonErr(400, 'unknown op');
    }
  },

  // Cron Trigger: R2 has no server-side TTL here, so the sweep is what makes
  // uploads actually self-destruct.
  async scheduled(event, env, ctx) {
    // Expiry is the one thing that must never depend on configuration.
    ctx.waitUntil(sweepExpired(env));
  },
};
