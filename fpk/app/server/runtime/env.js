/**
 * 运行时装配：把 fnOS 环境变量 / 本地开发参数，组装成业务代码认识的 env 对象
 *
 * 业务代码需要的 env：
 *   env.DB             D1 兼容层
 *   env.BUCKET         R2 兼容层
 *   env.ASSETS         静态资源
 *   env.SESSION_SECRET 会话签名密钥（自动生成，无需用户填写）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { D1Database } from './d1.js';
import { R2Bucket } from './r2.js';
import { AssetsBinding } from './assets.js';
import { BackupStore, resolveShareDir } from './backup.js';

export function resolvePaths({ root, dataDir, confDir } = {}) {
  const appRoot = path.resolve(root || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const data = dataDir || process.env.TRIM_PKGVAR || path.join(appRoot, '.data');
  const conf = confDir || process.env.TRIM_PKGETC || data;
  return {
    appRoot,
    dataDir: data,
    confDir: conf,
    dbFile: path.join(data, 'data.db'),
    qrDir: path.join(data, 'qr'),
    secretFile: path.join(conf, 'secret.key'),
    assetDir: path.join(appRoot, 'public'),
    assetUserDir: path.join(data, 'assets'),   // [v1.3.4] 用户目录覆盖资源（备份恢复的账单图背景图），跨升级保留
    schemaFile: path.join(appRoot, 'db', 'schema.sql'),
    seedFile: path.join(appRoot, 'db', 'seed.sql'),
  };
}

/** 会话密钥：首次启动自动生成，之后固定；用户永远不需要手填 */
export function ensureSecret(file) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (_) {
    /* 不存在则生成 */
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, secret, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* Windows 本地开发无权限位，忽略 */
  }
  return secret;
}

export function tableExists(db, name) {
  const row = db.sqlite
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
  return Number(row?.n || 0) > 0;
}

/** 安装向导的自定义管理员密码（一次性使用，仅首次建库时生效；不落盘、不写日志） */
function customAdminPassword() {
  const pw = String(process.env.PL_ADMIN_PASSWORD || '');
  return pw.length >= 6 && pw.length <= 192 ? pw : '';
}

/**
 * 与 src/handler.js 的 hashPassword 格式完全一致（pbkdf2-SHA256，60000 轮，16 字节随机盐），
 * 保证登录验证兼容；此处在建库阶段同步执行，故用 pbkdf2Sync 独立实现。
 */
function pbkdf2Hash(password) {
  const iter = 60000;
  const salt = crypto.randomBytes(16);
  const bits = crypto.pbkdf2Sync(password, salt, iter, 32, 'sha256');
  return `pbkdf2$${iter}$${salt.toString('base64')}$${bits.toString('base64')}`;
}

/** 首次运行建表 + 写入默认管理员；重复执行安全 */
export function initDatabase(db, paths, log = console) {
  if (tableExists(db, 'users')) {
    // [v1.2.7] 迁移：为已有数据库添加 role 列
    migrateRoleColumn(db, log);
    return { initialized: false };
  }

  const schema = fs.readFileSync(paths.schemaFile, 'utf8');
  db.execScript(schema);

  if (!tableExists(db, 'users')) throw new Error('建表失败：schema.sql 未生成 users 表');

  const hasUser = db.sqlite.prepare('SELECT count(*) AS n FROM users').get();
  if (Number(hasUser?.n || 0) === 0) {
    db.execScript(fs.readFileSync(paths.seedFile, 'utf8'));
    const pw = customAdminPassword();
    if (pw) {
      // 安装向导设置了管理员密码：把 seed 的默认哈希换掉（仅首次建库分支可达，不影响已有用户）
      db.sqlite.prepare('UPDATE users SET passwordHash=? WHERE userName=?').run(pbkdf2Hash(pw), 'admin');
      log.log('[init] 数据库已初始化，管理员账号 admin（密码为安装向导设置）');
    } else {
      log.log('[init] 数据库已初始化，默认管理员 admin / admin123');
    }
  } else {
    log.log('[init] 数据表已就绪');
  }
  return { initialized: true };
}

/** [v1.2.7] 为已有 users 表添加 role 列（幂等：列已存在则跳过） */
function migrateRoleColumn(db, log) {
  try {
    const cols = db.sqlite.prepare("PRAGMA table_info(users)").all();
    const hasRole = cols.some(c => c.name === 'role');
    if (!hasRole) {
      db.sqlite.prepare("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'editor'").run();
      // 升级现有管理员为 admin 角色
      db.sqlite.prepare("UPDATE users SET role='admin' WHERE isAdmin=1").run();
      log.log('[migrate] 已为 users 表添加 role 列');
    }
  } catch (e) {
    log.log('[migrate] role 列迁移跳过：' + (e.message || e));
  }
}

export function createEnv(options = {}) {
  const paths = resolvePaths(options);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.confDir, { recursive: true });

  const db = new D1Database(paths.dbFile);
  initDatabase(db, paths, options.log || console);

  return {
    paths,
    env: {
      DB: db,
      BUCKET: new R2Bucket(paths.qrDir),
      ASSETS: new AssetsBinding(paths.assetDir, paths.assetUserDir),
      BACKUP: new BackupStore({
        dataDir: paths.dataDir,
        shareDir: resolveShareDir(process.env.TRIM_APPDEST),
      }),
      SESSION_SECRET: ensureSecret(paths.secretFile),
      APP_VERSION: options.version || '1.1.0',
      DATA_DIR: paths.dataDir,
    },
  };
}
