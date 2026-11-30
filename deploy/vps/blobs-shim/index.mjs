// Stand-in for @netlify/blobs on the VPS. Each store is a folder and each key is a JSON file
// under BLOBS_DIR (default /var/lib/fplpeek/blobs). Covers the calls fplpeek makes:
// getStore(name).get(key, {type}), .set, .setJSON(key, value, {onlyIfNew}), .delete, .list.
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.BLOBS_DIR || '/var/lib/fplpeek/blobs';
const safe = s => encodeURIComponent(String(s)).replace(/\./g, '%2E');

export function getStore(options) {
  const name = typeof options === 'string' ? options : options?.name;
  if (!name) throw new Error('getStore needs a store name');
  const dir = path.join(ROOT, safe(name));
  const file = key => path.join(dir, safe(key));

  async function write(key, data, { onlyIfNew = false } = {}) {
    await fs.mkdir(dir, { recursive: true });
    const target = file(key);
    if (onlyIfNew) {
      try { await fs.writeFile(target, data, { flag: 'wx' }); return { modified: true }; }
      catch (e) { if (e.code === 'EEXIST') return { modified: false }; throw e; }
    }
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, target); // atomic replace
    return { modified: true };
  }

  return {
    async get(key, { type = 'text' } = {}) {
      let buf;
      try { buf = await fs.readFile(file(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      if (type === 'json') return JSON.parse(buf.toString('utf8'));
      if (type === 'arrayBuffer') return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      if (type === 'blob') return new Blob([buf]);
      return buf.toString('utf8');
    },
    set: (key, value, opts) => write(key, typeof value === 'string' ? value : Buffer.from(value), opts),
    setJSON: (key, value, opts) => write(key, JSON.stringify(value), opts),
    async delete(key) { await fs.rm(file(key), { force: true }); },
    async list() {
      let names = [];
      try { names = await fs.readdir(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      return { blobs: names.filter(n => !n.endsWith('.tmp')).map(n => ({ key: decodeURIComponent(n), etag: '' })), directories: [] };
    },
  };
}
