// Expiry, sweep and reservation semantics for the Worker, tested without wrangler.
// Run: node test/sweep.test.mjs
import { MockR2 } from './mock-r2.mjs';
import worker from '../src/worker.js';

const env = { BUCKET: new MockR2(), SWEEP_TOKEN: 'a'.repeat(64), MAX_CHUNKS: '128',
              MAX_FILE_BYTES: '536870912', MAX_CHUNK_BYTES: '6291474', MAX_TTL_HOURS: '24' };

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`);
};

const req = (path, init = {}) => worker.fetch(new Request('https://x.test' + path, init), env);
const post = (path, body) => req(path, { method: 'POST', body });
const id32 = () => 'ab'.repeat(16);

// ---- 1. reserve is atomic: second reserve on the same id is refused ---------
{
  const id = 'c'.repeat(32);
  const a = await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: id }));
  const b = await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: id }));
  check('reserve with client hash -> 200', a.status === 200, 'HTTP ' + a.status);
  check('second reserve on same id -> 409', b.status === 409, 'HTTP ' + b.status);
}

// ---- 2. expiry: info answers 410 and the sweep removes the objects ----------
{
  const id = 'd'.repeat(32);
  await post('/api/send?op=new', JSON.stringify({ chunks: 2, size: 100, ttl: 1, hash: id }));
  await post(`/api/send?op=put&id=${id}&seq=0`, new Uint8Array([1, 2, 3]));
  // age the reservation by rewriting info.json in the past
  const expired = { id, chunks: 2, size: 100, ttl: 1, created: 1, expires: 2, meta: 0 };
  env.BUCKET.forceSetKey(`send/${id}/info.json`, JSON.stringify(expired));

  const info = await req(`/api/send?op=info&id=${id}`);
  check('expired upload -> 410', info.status === 410, 'HTTP ' + info.status);
  check('expired upload objects deleted on read',
    env.BUCKET.keys().filter(k => k.startsWith(`send/${id}/`)).length === 0,
    env.BUCKET.keys().filter(k => k.startsWith(`send/${id}/`)).length + ' keys left');
}

// ---- 3. put still allowed on an expired upload (transfer straddling the TTL)
{
  const id = 'e'.repeat(32);
  await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: id }));
  env.BUCKET.forceSetKey(`send/${id}/info.json`,
    JSON.stringify({ id, chunks: 1, size: 10, ttl: 1, created: 1, expires: 2, meta: 0 }));
  const put = await post(`/api/send?op=put&id=${id}&seq=0`, new Uint8Array([9]));
  check('put on expired upload -> 200 (finishes, sweep collects)', put.status === 200, 'HTTP ' + put.status);
  await post(`/api/send?op=burn&id=${id}`);
}

// ---- 4. sweep: auth, then removes expired, keeps fresh ---------------------
{
  const fresh = 'f'.repeat(32), stale = '1'.repeat(32);
  await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 24, hash: fresh }));
  await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: stale }));
  env.BUCKET.forceSetKey(`send/${stale}/info.json`,
    JSON.stringify({ id: stale, chunks: 1, size: 10, ttl: 1, created: 1, expires: 2, meta: 0 }));

  const bad = await req('/api/send?op=sweep&key=' + 'b'.repeat(64));
  check('sweep with wrong token -> 403', bad.status === 403, 'HTTP ' + bad.status);

  const none = await req('/api/send?op=sweep');
  check('sweep with no token -> 403', none.status === 403, 'HTTP ' + none.status);

  const good = await req('/api/send?op=sweep&key=' + 'a'.repeat(64));
  const body = await good.json();
  check('sweep with the right token -> 200', good.status === 200, 'HTTP ' + good.status);
  check('sweep removed the expired upload only', body.removed === 1, JSON.stringify(body));
  check('fresh upload survived the sweep',
    env.BUCKET.keys().some(k => k.startsWith(`send/${fresh}/`)), 'fresh keys present');
  check('expired upload gone',
    !env.BUCKET.keys().some(k => k.startsWith(`send/${stale}/`)), 'stale keys absent');
}

// ---- 5. dead reservation (no info.json, old) is collected -----------------
{
  const dead = '2'.repeat(32);
  await env.BUCKET.put(`send/${dead}/000000.bin`, new Uint8Array([1]));
  // backdate it by hand
  const o = env.BUCKET.store.get(`send/${dead}/000000.bin`);
  o.uploaded = new Date(Date.now() - 3 * 3600 * 1000);
  const r = await req('/api/send?op=sweep&key=' + 'a'.repeat(64));
  const b = await r.json();
  check('sweep collects a dead reservation', b.removed >= 1, JSON.stringify(b));
  check('dead reservation keys deleted',
    !env.BUCKET.keys().some(k => k.startsWith(`send/${dead}/`)), 'gone');
}

// ---- 6. pagination: list() is paged at 3 objects, sweep still sees all -----
{
  for (let i = 0; i < 7; i++) {
    const id = ('a' + i).padEnd(32, '0').replace(/[^a-f0-9]/g, 'f');
    await post('/api/send?op=new', JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: id }));
    env.BUCKET.forceSetKey(`send/${id}/info.json`,
      JSON.stringify({ id, chunks: 1, size: 10, ttl: 1, created: 1, expires: 2, meta: 0 }));
  }
  const before = env.BUCKET.keys().length;
  const r = await req('/api/send?op=sweep&key=' + 'a'.repeat(64));
  const b = await r.json();
  check('sweep paginates and removes across pages', b.removed >= 7, `removed=${b.removed}, keys ${before} -> ${env.BUCKET.keys().length}`);
}

// ---- 7. no SWEEP_TOKEN configured: HTTP endpoint closed, cron still sweeps ----
{
  // fresh env with the secret absent, as a one-click deploy would leave it
  const env2 = { BUCKET: env.BUCKET, MAX_CHUNKS: '128', MAX_FILE_BYTES: '536870912',
                 MAX_CHUNK_BYTES: '6291474', MAX_TTL_HOURS: '24' };
  const id = '3'.repeat(32);
  await worker.fetch(new Request('https://x.test/api/send?op=new',
    { method: 'POST', body: JSON.stringify({ chunks: 1, size: 10, ttl: 1, hash: id }) }), env2);
  env2.BUCKET.forceSetKey(`send/${id}/info.json`,
    JSON.stringify({ id, chunks: 1, size: 10, ttl: 1, created: 1, expires: 2, meta: 0 }));

  // the HTTP endpoint must refuse rather than expose unauthenticated deletion
  for (const q of ['', '&key=', '&key=' + 'a'.repeat(64)]) {
    const r = await worker.fetch(new Request(`https://x.test/api/send?op=sweep${q}`), env2);
    check(`no SWEEP_TOKEN: sweep${q ? ' with a key' : ' with no key'} -> 403`, r.status === 403, 'HTTP ' + r.status);
  }

  // the cron path must still expire, with no secret at all
  let waited = null;
  await worker.scheduled({ cron: '*/15 * * * *' }, env2, { waitUntil: (p) => { waited = p; } });
  if (waited) await waited;
  check('no SWEEP_TOKEN: cron sweep still deletes expired uploads',
    !env2.BUCKET.keys().some(k => k.startsWith(`send/${id}/`)), 'expired keys gone');

  // and a fresh upload survives it
  const keep = '4'.repeat(32);
  await worker.fetch(new Request('https://x.test/api/send?op=new',
    { method: 'POST', body: JSON.stringify({ chunks: 1, size: 10, ttl: 24, hash: keep }) }), env2);
  await worker.scheduled({ cron: '*/15 * * * *' }, env2, { waitUntil: (p) => { waited = p; } });
  if (waited) await waited;
  check('no SWEEP_TOKEN: cron sweep keeps a fresh upload',
    env2.BUCKET.keys().some(k => k.startsWith(`send/${keep}/`)), 'fresh keys present');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
