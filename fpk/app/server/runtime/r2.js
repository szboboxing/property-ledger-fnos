/**
 * R2 兼容层：Cloudflare R2 API -> 本地文件目录
 *
 * 业务代码只用到：bucket.get(key) / bucket.put(key, bytes, {httpMetadata, customMetadata})
 * 返回对象需带 body / httpMetadata.contentType / httpEtag。
 *
 * 存储结构：
 *   <dir>/<key>              图片本体
 *   <dir>/.meta/<key>.json   内容类型、自定义元数据
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function safeJoin(root, key) {
  const k = String(key || '').replace(/\\/g, '/');
  if (!k || k.includes('\0')) throw new Error('非法对象名');
  const target = path.resolve(root, k);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('非法对象名');
  return target;
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new Error('不支持的存储内容类型');
}

export class R2Bucket {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.meta'), { recursive: true });
  }

  metaPath(key) {
    return path.join(this.dir, '.meta', `${String(key).replace(/\//g, '__')}.json`);
  }

  async get(key) {
    let file;
    try {
      file = safeJoin(this.dir, key);
    } catch (_) {
      return null;
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;

    const body = fs.readFileSync(file);
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(this.metaPath(key), 'utf8'));
    } catch (_) {
      /* 元数据缺失时按默认处理 */
    }
    return {
      key,
      body,
      size: body.length,
      httpEtag: `"${crypto.createHash('md5').update(body).digest('hex')}"`,
      httpMetadata: { contentType: meta.contentType || 'application/octet-stream' },
      customMetadata: meta.customMetadata || {},
      async arrayBuffer() {
        return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      },
      async text() {
        return body.toString('utf8');
      },
    };
  }

  async put(key, value, options = {}) {
    const file = safeJoin(this.dir, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const buf = toBuffer(value);

    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, file);

    const meta = {
      contentType: options?.httpMetadata?.contentType || 'application/octet-stream',
      customMetadata: options?.customMetadata || {},
      size: buf.length,
      updatedAt: new Date().toISOString(),
    };
    const mp = this.metaPath(key);
    fs.mkdirSync(path.dirname(mp), { recursive: true });
    fs.writeFileSync(mp, JSON.stringify(meta), { mode: 0o600 });

    return { key, size: buf.length, etag: `"${crypto.createHash('md5').update(buf).digest('hex')}"` };
  }

  async delete(key) {
    try {
      const file = safeJoin(this.dir, key);
      if (fs.existsSync(file)) fs.unlinkSync(file);
      const mp = this.metaPath(key);
      if (fs.existsSync(mp)) fs.unlinkSync(mp);
    } catch (_) {
      /* 删除失败不影响调用方 */
    }
  }
}
