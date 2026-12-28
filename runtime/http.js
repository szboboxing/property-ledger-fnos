/**
 * HTTP 兼容层：Node http <-> Web Fetch API
 *
 * 职责：
 * 1. 把 Node 的 IncomingMessage 转成标准 Request，交给上游 handler
 * 2. 把 handler 返回的 Response 写回 Node 响应
 * 3. 统一网关前缀剥离：/app/property-ledger/xxx -> /xxx
 *
 * 上游业务代码只依赖标准 Fetch API，这一层保证它完全无感。
 */
import http from 'node:http';

const MAX_BODY = 16 * 1024 * 1024; // 业务层自己限制 8MB，这里留足余量

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { code: 'E_BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function firstHeader(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

export function createAppServer(handler, env, options = {}) {
  const prefix = options.prefix || '';

  return http.createServer(async (req, res) => {
    const started = Date.now();
    try {
      // ---- 前缀处理 ----
      const rawUrl = req.url || '/';
      const qIndex = rawUrl.indexOf('?');
      let pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
      const search = qIndex >= 0 ? rawUrl.slice(qIndex) : '';

      if (prefix) {
        if (pathname === prefix) {
          // 少了结尾斜杠，相对路径会解析错位，必须纠正
          res.statusCode = 301;
          res.setHeader('Location', `${prefix}/${search}`);
          res.end();
          return;
        }
        if (pathname.startsWith(prefix + '/')) {
          pathname = pathname.slice(prefix.length) || '/';
        }
      }

      // ---- 构造标准 Request ----
      const proto = firstHeader(req.headers['x-forwarded-proto']) || 'http';
      const host = firstHeader(req.headers['x-forwarded-host']) || req.headers.host || 'localhost';
      const url = `${proto}://${host}${pathname}${search}`;

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
        else headers.set(key, value);
      }
      // 真实来源地址：网关转发时 remoteAddress 全部是 127.0.0.1
      // 直连端口时这里就是真实客户端 IP，用独立头部传给业务层，
      // 避免客户端伪造 X-Forwarded-For 绕过登录限流
      const socketIp = req.socket?.remoteAddress || '';
      if (socketIp) headers.set('x-pl-socket-ip', socketIp);
      if (!headers.has('x-real-ip') && socketIp) {
        headers.set('x-real-ip', socketIp);
      }

      let body;
      if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req);

      const webRequest = new Request(url, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
      });

      // ---- 交给业务 handler ----
      const webResponse = await handler.fetch(webRequest, env, {});

      // ---- 写回 ----
      res.statusCode = webResponse.status;
      webResponse.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') return;
        res.setHeader(key, value);
      });
      const cookies =
        typeof webResponse.headers.getSetCookie === 'function'
          ? webResponse.headers.getSetCookie()
          : [];
      if (cookies.length) res.setHeader('set-cookie', cookies);

      const buf = Buffer.from(await webResponse.arrayBuffer());
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);

      if (options.accessLog !== false && !pathname.startsWith('/qr/')) {
        console.log(`[http] ${req.method} ${pathname}${search ? '?…' : ''} ${webResponse.status} ${Date.now() - started}ms`);
      }
    } catch (err) {
      if (err && err.code === 'E_BODY_TOO_LARGE') {
        res.statusCode = 413;
        res.end('Payload Too Large');
        return;
      }
      console.error('[http] 未捕获异常', err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      }
      res.end('Internal Server Error');
    }
  });
}
