#!/usr/bin/env node
/**
 * 物业管理台账 · 飞牛 fnOS 版入口
 *
 * 生产：由 cmd/main 以应用用户身份启动
 *   - 监听 target/app.sock，接入飞牛统一网关（桌面图标）
 *   - 同时监听安装时用户指定的端口，供手机 / 公网直连
 * 开发：node server.js --port 8099 直接浏览器访问 http://127.0.0.1:8099/
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnv } from './runtime/env.js';
import { createAppServer } from './runtime/http.js';
import handler from './src/handler.js';

const GATEWAY_PREFIX = process.env.APP_GATEWAY_PREFIX || '/app/property-ledger';
const SOCKET_NAME = 'app.sock';

function parseArgs(argv) {
  const out = { port: process.env.APP_PORT ? Number(process.env.APP_PORT) : 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--data') out.dataDir = argv[++i];
    else if (a === '--conf') out.confDir = argv[++i];
    else if (a === '--socket') out.socket = argv[++i];
    else if (a === '--init-only') out.initOnly = true;
  }
  return out;
}

function log(msg) {
  console.log(`[property-ledger] ${msg}`);
}

function makeServer(env) {
  const server = createAppServer(handler, env, { prefix: GATEWAY_PREFIX });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return server;
}

/** Unix Socket 监听（统一网关） */
function listenSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

/** TCP 端口监听（手机 / 公网直连） */
function listenPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = path.dirname(fileURLToPath(import.meta.url));

  const { env, paths } = createEnv({ root, dataDir: args.dataDir, confDir: args.confDir });
  log(`数据目录 ${paths.dataDir}`);
  log(`配置目录 ${paths.confDir}`);

  if (args.initOnly) {
    log('初始化完成，退出');
    return;
  }

  // 网关与端口各自一个 http 实例：同一个 server 不能 listen 两次
  const servers = [];

  // ---- 统一网关：Unix Socket ----
  const socketPath = args.socket || (process.env.TRIM_APPDEST ? path.join(process.env.TRIM_APPDEST, SOCKET_NAME) : '');
  if (socketPath) {
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch (_) {
      /* 旧 socket 可能被占用，交给 listen 报错 */
    }
    const socketServer = makeServer(env);
    await listenSocket(socketServer, socketPath);
    servers.push(socketServer);
    try {
      fs.chmodSync(socketPath, 0o660);
    } catch (_) {
      /* 权限位失败不致命：网关以 root 连接 */
    }
    log(`网关已就绪 ${socketPath} -> ${GATEWAY_PREFIX}`);
  }

  // ---- 独立端口：手机 / 公网直连（支持「应用设置-配置」热切换：SIGUSR1 → 重读 port.conf）----
  // 端口被占用时不让整个应用挂掉——桌面图标走网关，仍可正常使用
  let portServerRef = null;
  let currentPort = 0;

  const reloadPort = async () => {
    let want = 0;
    try {
      want = Number(String(fs.readFileSync(path.join(paths.confDir, 'port.conf'), 'utf8')).replace(/[^0-9]/g, '')) || 0;
    } catch (_) {
      return; /* 配置缺失：保持现状 */
    }
    if (!want || want === currentPort) return;
    const oldPort = currentPort;
    const oldRef = portServerRef;
    const ns = makeServer(env);
    try {
      await listenPort(ns, want); // 先绑新端口，成功后再关旧端口，不出现空档
    } catch (err) {
      try { ns.close(); } catch (_) { /* 未成功监听，忽略 */ }
      console.error(
        `[property-ledger] 新端口 ${want} 监听失败（可能被占用），继续使用当前端口 ${oldPort || '（无）'}；` +
          '可在「应用设置-配置」改回其他端口重试。',
      );
      return;
    }
    portServerRef = ns;
    currentPort = want;
    servers.push(ns);
    if (oldRef) {
      // 优雅关闭可能因 keep-alive 空闲连接长时间不返回：先断空闲连接，2 秒后强断全部，确保旧端口必释放
      try { oldRef.closeIdleConnections(); } catch (_) { /* 旧版本 Node 无此 API */ }
      await new Promise((r) => {
        const force = setTimeout(() => {
          try { oldRef.closeAllConnections(); } catch (_) { /* 同上 */ }
        }, 2000);
        oldRef.close(() => { clearTimeout(force); r(); });
      });
    }
    log(`端口已热切换 ${oldPort || '（无）'} -> ${want}：http://0.0.0.0:${want}/ （飞牛桌面访问不受影响）`);
  };

  if (args.port) {
    const portServer = makeServer(env);
    try {
      await listenPort(portServer, args.port);
      portServerRef = portServer;
      currentPort = args.port;
      servers.push(portServer);
      log(`端口服务已就绪：http://0.0.0.0:${args.port}${GATEWAY_PREFIX}/ （也可直接访问 http://0.0.0.0:${args.port}/）`);
    } catch (err) {
      console.error(
        `[property-ledger] 端口 ${args.port} 监听失败（${err && err.code ? err.code : err}）：` +
          '端口可能已被占用。飞牛桌面访问不受影响，可改端口后重启应用。',
      );
      try {
        portServer.close();
      } catch (_) {
        /* 未成功监听，忽略 */
      }
    }
  }

  // 「应用设置-配置」提交 → config_callback 写 port.conf 后发 SIGUSR1，热切换端口；
  // 多次触发串行执行，避免并发切换乱序
  let reloadChain = Promise.resolve();
  process.on('SIGUSR1', () => {
    reloadChain = reloadChain
      .then(() => reloadPort())
      .catch((e) => console.error('[property-ledger] 端口热切换异常', e && e.message ? e.message : e));
  });

  if (!servers.length) {
    console.error('未指定监听方式：生产需 TRIM_APPDEST，开发请加 --port 8099');
    process.exit(1);
  }

  const shutdown = (signal) => {
    log(`收到 ${signal}，正在停止`);
    let left = servers.length;
    const done = () => {
      if (socketPath && fs.existsSync(socketPath)) {
        try {
          fs.unlinkSync(socketPath);
        } catch (_) {
          /* 清理尽力而为 */
        }
      }
      process.exit(0);
    };
    for (const s of servers) {
      s.close(() => {
        left -= 1;
        if (left <= 0) done();
      });
    }
    setTimeout(done, 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[property-ledger] 启动失败', err && err.stack ? err.stack : err);
  process.exit(1);
});
