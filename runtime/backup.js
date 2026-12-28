/**
 * NAS 备份适配层
 *
 * 把"导出快照"落成 NAS 上的真实文件，供文件管理器直接看到、随时拷走。
 *
 * 目录策略：
 * 1. 默认：应用声明的共享目录（config/resource 的 data-share）
 *    - NAS 上由系统创建并授予 ACL，路径来自 TRIM_DATA_SHARE_PATHS
 *    - 本地开发退化为 <数据目录>/backups
 * 2. 自定义：用户在界面里通过飞牛授权 API 选择目录（pickUserFile），
 *    系统会为该目录授予应用用户 ACL，之后这里才能写入。
 *
 * 安全：
 * - 只接受绝对路径；生产环境要求位于 /vol* 存储卷下
 * - 写入前做一次真实的写探测，失败给出明确原因，不静默成功
 * - 原子写：先写 .tmp 再 rename，避免半份文件
 */
import fs from 'node:fs';
import path from 'node:path';

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export class BackupStore {
  constructor(opts = {}) {
    this.shareDir = opts.shareDir || '';
    this.dataDir = opts.dataDir || '';
  }

  defaultDir() {
    return this.shareDir || path.join(this.dataDir, 'backups');
  }

  normalize(dir) {
    const d = String(dir || '').trim();
    return path.resolve(d || this.defaultDir());
  }

  async info(current) {
    const dir = this.normalize(current);
    const isDefault = !String(current || '').trim();
    let exists = false;
    let writable = false;
    try {
      exists = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch (_) {
      exists = false;
    }
    if (exists) {
      try {
        fs.accessSync(dir, fs.constants.W_OK);
        writable = true;
      } catch (_) {
        writable = false;
      }
    }

    let last = null;
    let count = 0;
    if (exists) {
      try {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
        count = files.length;
        if (files.length) last = path.join(dir, files[files.length - 1]);
      } catch (_) {
        /* 目录不可读时保持空信息 */
      }
    }
    return { dir, isDefault, exists, writable, last, count };
  }

  async probe(dir) {
    const d = String(dir || '').trim();
    if (!d || !path.isAbsolute(d)) return { ok: false, error: '请提供绝对路径。' };

    // 生产环境只允许存储卷，防止写到系统目录
    if (!d.startsWith('/vol') && process.env.TRIM_PKGVAR) {
      return { ok: false, error: '只能选择存储空间（/vol）下的目录。' };
    }

    let st;
    try {
      st = fs.statSync(d);
    } catch (_) {
      return { ok: false, error: '目录不存在。' };
    }
    if (!st.isDirectory()) return { ok: false, error: '目标不是目录。' };

    const t = path.join(d, `.pl-write-test-${Date.now()}`);
    try {
      fs.writeFileSync(t, 'ok', { mode: 0o600 });
      fs.unlinkSync(t);
    } catch (_) {
      return { ok: false, error: '目录不可写：请通过“选择目录”完成授权后再试。' };
    }
    return { ok: true };
  }

  async save(snapshot, current) {
    const dir = this.normalize(current);

    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {
      /* 目录不可创建时由 probe 给出明确错误 */
    }

    const gate = await this.probe(dir);
    if (!gate.ok) return { ok: false, error: `${gate.error}（目录：${dir}）` };

    const name = `物业管理台账备份-${stamp()}.json`;
    const full = path.join(dir, name);
    const body = JSON.stringify(snapshot, null, 1);
    const tmp = `${full}.tmp`;

    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o640 });
    fs.renameSync(tmp, full);

    return { ok: true, path: full, dir, name, bytes: Buffer.byteLength(body) };
  }
}

/** 解析共享目录：优先 TRIM_DATA_SHARE_PATHS 中带 backups 的项 */
export function resolveShareDir(appDest) {
  const raw = String(process.env.TRIM_DATA_SHARE_PATHS || '').trim();
  if (raw) {
    const parts = raw.split(':').map((s) => s.trim()).filter(Boolean);
    const hit = parts.find((p) => p.includes('backups')) || parts[0];
    if (hit) return hit;
  }
  if (appDest) return path.join(appDest, 'share', 'backups');
  return '';
}
