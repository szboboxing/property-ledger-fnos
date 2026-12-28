/**
 * ASSETS 兼容层：Cloudflare Static Assets -> 本地 public 目录
 *
 * 业务代码里 serveStatic 只调用 env.ASSETS.fetch(request)，
 * 并对返回的 headers/body 做二次包装，因此这里返回标准 Response 即可。
 */
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export class AssetsBinding {
  constructor(dir) {
    this.dir = path.resolve(dir);
    if (!fs.existsSync(this.dir)) throw new Error(`静态资源目录不存在：${this.dir}`);
  }

  async fetch(request) {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch (_) {
      return new Response('Bad Request', { status: 400 });
    }

    if (pathname === '/' || pathname === '') pathname = '/index.html';
    if (pathname.endsWith('/')) pathname += 'index.html';
    if (pathname.includes('\0')) return new Response('Bad Request', { status: 400 });

    const target = path.resolve(this.dir, '.' + pathname);
    if (target !== this.dir && !target.startsWith(this.dir + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }

    let stat;
    try {
      stat = fs.statSync(target);
    } catch (_) {
      return new Response('Not Found', { status: 404 });
    }
    if (!stat.isFile()) return new Response('Not Found', { status: 404 });

    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    const isHtml = type.startsWith('text/html');
    const headers = {
      'Content-Type': type,
      'Content-Length': String(stat.size),
      ETag: `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
      // HTML 不做启发式缓存，保证应用升级后 iframe 重新加载即拿到新前端
      ...(isHtml ? { 'Cache-Control': 'no-cache' } : {}),
    };

    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(fs.readFileSync(target), { status: 200, headers });
  }
}
