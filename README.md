# axio send (Cloudflare)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/s4chdev/axio-send-cf)

End-to-end encrypted, self-destructing file transfer, running entirely on Cloudflare:
one Worker, R2 for ciphertext, static assets for the shell, one Cron Trigger for
expiry. No server, no PHP, no container, nothing to patch.

The browser encrypts with AES-256-GCM and keeps the secret in the URL fragment, so
Cloudflare only ever holds opaque blobs. The key never touches the Worker.

## Layout

```
wrangler.toml            Worker, R2 binding, assets, cron, tuning vars
src/worker.js            the whole backend, ~330 lines, no dependencies
public/send/index.html   app shell
public/send/qrcode.min.js  share-link QR generator
docs/wire-format.md      the contract: link shape, key schedule, every op
tests/conformance.sh     22-check HTTP contract suite
tests/browser-e2e.js     Playwright round trip through the real page
test/sweep.test.mjs      expiry, sweep, reservation, list-pagination tests
test/mock-r2.mjs         in-memory R2 stand-in used by those tests
```

## Run it locally, no account needed

```bash
node test/sweep.test.mjs                       # 19 checks, in-memory R2
npx wrangler@4 dev --local --port 8787         # Miniflare, simulated R2
./tests/conformance.sh http://127.0.0.1:8787/api/send        # 22 checks
BASE=http://127.0.0.1:8787 API_PATH=/api/send node tests/browser-e2e.js   # 12 checks
```

Expected: 22/22, 12/12, 19/19. The browser test stages a real file through the input,
uploads it, follows the share link, checks the page decrypts the filename, decrypts
chunk 0 independently from `docs/wire-format.md`, then burns the upload.

## Deploy

### One click

Hit the button above. Cloudflare clones this repo into your account, provisions the
R2 bucket from `wrangler.toml`, and deploys. No secrets are required; `SWEEP_TOKEN` is
optional and only opens the manual sweep endpoint.

Afterwards, open the Worker and **add a rate limiting rule** (see below). That is the
one step a button cannot do for you.

### By hand

```bash
npx wrangler login                        # or export CLOUDFLARE_API_TOKEN=...
npx wrangler r2 bucket create axio-send
npx wrangler deploy
# optional, only for the manual sweep endpoint:
# npx wrangler secret put SWEEP_TOKEN     # paste: openssl rand -hex 32
```

It lands on your `workers.dev` subdomain. For a real hostname add a route:

```toml
routes = [{ pattern = "send.example.com/*", zone_name = "example.com" }]
```

The frontend builds share links from `location.origin`, so it follows whatever
hostname you serve it from. No rebuild, no config.

## Rate limiting is mandatory

The share link carries an 8-character key, which is 48 bits. That is only defensible
while guessing is throttled, so create a Cloudflare Rate Limiting rule before you
share the URL:

- path `/api/send`, method POST, 2 requests per second per IP, block for 10 s

This is a zone-level product setting; `wrangler.toml` cannot express it. The numbers
behind the 48-bit choice, and what invalidates it, are in `docs/wire-format.md`.

## Quotas, honestly

- Workers Free: 100k requests/day. A 512 MB share is 177 requests (86 chunk PUTs, 86
  GETs, 5 control calls), so about 564 maximum-size transfers per day. A 30-byte file
  is 5 requests.
- R2 Free: 10 GB, which is 20 resident 512 MB files. This is the real ceiling: the
  app is quota-bound rather than disk-bound.
- Workers Free caps CPU at 10 ms per request. Streaming a body is wall time, not CPU,
  so transfers are unaffected. If request count ever hurts, raise the chunk size:
  it is client-side only and readers learn the count from `op=info`.

## Operating notes

- No disk means no CLI. Expiry is the Cron Trigger every 15 minutes and needs no
  configuration at all. If you set `SWEEP_TOKEN` you also get
  `curl "https://<host>/api/send?op=sweep&key=$SWEEP_TOKEN"` for on-demand sweeping;
  leave it unset and that endpoint answers 403 while the cron keeps working.
- Logs: `npx wrangler tail`. The Worker deliberately logs no ids, sizes or keys.
- Expiry is enforced two ways: `op=info` deletes and answers 410, and the cron sweeps
  remaining expired objects. A `put` is still allowed on an expired upload so a
  transfer that straddles the TTL can finish.

## Security notes

- The server never sees plaintext, keys, or filenames.
- Ids are validated against `^[a-f0-9]{32}$` before any object access.
- Chunks are written with a conditional put, so a re-upload of the same seq returns
  409 instead of overwriting.
- Reservation is a conditional put too, so two uploads cannot share an id.
- The bucket is private. Do not add a public route or custom domain to R2.
- The sweep token is compared in constant time against a Worker secret.

MIT. See `LICENSE`.
