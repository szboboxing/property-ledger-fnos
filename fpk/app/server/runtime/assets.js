/**
 * ASSETS 兼容层：Cloudflare Static Assets -> 本地 public 目录
 *
 * 业务代码里 serveStatic 只调用 env.ASSETS.fetch(request)，
 * 并对返回的 headers/body 做二次包装，因此这里返回标准 Response 即可。
 *
 * [v1.3.4] 新增 userDir（数据目录 assets/）：用户可恢复的静态资源（账单图背景图）
 * 写在这里，跨应用升级保留；读取时 userDir 覆盖优先，其次才是安装包自带的 public 目录。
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
  constructor(dir, userDir) {
    this.dir = path.resolve(dir);
    if (!fs.existsSync(this.dir)) throw new Error(`静态资源目录不存在：${this.dir}`);
    this.userDir = userDir ? path.resolve(userDir) : '';
  }

  /** 在目录内解析相对路径；越界返回 null */
  inside(base, rel) {
    const target = path.resolve(base, rel);
    if (target === base || target.startsWith(base + path.sep)) return target;
    return null;
  }

  /** 实际落盘位置：用户目录（可写、跨升级保留）优先，其次安装包自带 public */
  locate(pathname) {
    const rel = '.' + pathname;
    if (this.userDir) {
      const inUser = this.inside(this.userDir, rel);
      if (inUser) {
        try { if (fs.statSync(inUser).isFile()) return inUser; } catch (_) { /* 回退到安装包资源 */ }
      }
    }
    return this.inside(this.dir, rel);
  }

  /** 备份用：列出符合正则的静态文件名（用户目录 + 安装包目录，去重排序） */
  listNames(re) {
    const set = new Set();
    for (const d of [this.dir, this.userDir]) {
      if (!d) continue;
      let files = [];
      try { files = fs.readdirSync(d); } catch (_) { continue; }
      for (const f of files) { if (re.test(f)) set.add(f); }
    }
    return Array.from(set).sort();
  }

  /** 备份用：读取静态文件原始字节（用户目录覆盖优先） */
  readRaw(name) {
    const n = String(name || '');
    if (!n || n !== path.basename(n)) return null;
    const target = this.locate('/' + n);
    if (!target) return null;
    try { return fs.readFileSync(target); } catch (_) { return null; }
  }

  /** 恢复用：把静态文件写入用户目录（原子写，跨应用升级保留） */
  writeRaw(name, bytes) {
    const n = String(name || '');
    if (!this.userDir || !/^[A-Za-z0-9._-]+$/.test(n)) return false;
    try {
      fs.mkdirSync(this.userDir, { recursive: true });
      const full = path.join(this.userDir, n);
      const tmp = `${full}.tmp`;
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, full);
      return true;
    } catch (_) {
      return false;
    }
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

    const target = this.locate(pathname);
    if (!target) return new Response('Forbidden', { status: 403 });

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
