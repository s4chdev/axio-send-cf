// In-memory stand-in for an R2 bucket binding, enough of the surface that
// src/worker.js exercises: get, head, put (with onlyIf), delete, list.
export class MockR2 {
  constructor() {
    this.store = new Map(); // key -> { body: Uint8Array, uploaded: Date, contentType }
  }

  async get(key) {
    const o = this.store.get(key);
    if (!o) return null;
    return {
      body: new Blob([o.body]).stream(),
      size: o.body.byteLength,
      json: async () => JSON.parse(new TextDecoder().decode(o.body)),
      arrayBuffer: async () => o.body.buffer,
      httpMetadata: { contentType: o.contentType },
    };
  }

  async head(key) {
    const o = this.store.get(key);
    if (!o) return null;
    return { key, size: o.body.byteLength, uploaded: o.uploaded };
  }

  // Returns null when the onlyIf precondition fails, mirroring R2.
  async put(key, value, opts = {}) {
    if (opts.onlyIf?.etagDoesNotMatch === '*' && this.store.has(key)) return null;
    let bytes;
    if (typeof value === 'string') bytes = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (value instanceof Uint8Array) bytes = value;
    else throw new Error('MockR2.put: unsupported body type');
    this.store.set(key, {
      body: bytes,
      uploaded: new Date(),
      contentType: opts.httpMetadata?.contentType || 'application/octet-stream',
    });
    return { key };
  }

  async delete(keys) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
  }

  async list({ prefix = '', cursor } = {}) {
    const all = [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const start = cursor ? Number(cursor) : 0;
    const pageSize = 3; // small on purpose: forces the pagination branches to run
    const slice = all.slice(start, start + pageSize);
    const truncated = start + pageSize < all.length;
    return {
      objects: slice.map(([k, o]) => ({ key: k, size: o.body.byteLength, uploaded: o.uploaded })),
      truncated,
      cursor: truncated ? String(start + pageSize) : undefined,
    };
  }

  // test helper: rewrite an object in place, bypassing preconditions
  forceSetKey(key, body) {
    this.store.set(key, { body: new TextEncoder().encode(body), uploaded: new Date(), contentType: 'application/json' });
  }
  keys() {
    return [...this.store.keys()].sort();
  }
}
