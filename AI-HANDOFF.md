# AI 交接文档 · property-ledger（飞牛 fnOS 版「物业台账」）

> **本文档写给接手本项目的 AI 助手：交给 AI 读完即可继续干活。**
> 生成时间：2026-12-30　|　开发者账号：145105@qq.com（波波星）

---

## 0. 一句话现状

- 应用「物业台账」（包名 property-ledger）**v1.3.3 已上线**（2026-12-30，x86）。
- **v1.3.4**（备份快照包含 21 张账单图背景图）已提交飞牛开发者中心审核（提交时状态「正在审核中」），源码已同步发布到四平台仓库。
- **待办**：① 审核通过后，两台 NAS 在应用中心手动升级 1.3.4（fpk 已就位）；② 升级后验证备份含图、恢复不丢图；③ 后续版本按「四、发布流程」复用。

## 1. 代码在哪

| 位置 | 说明 |
|------|------|
| 本地主源码 | `D:\Data\TeleAgent的工作空间\fnos-dev\property-ledger-handoff\property-ledger-handoff\property-ledger-fnos\` |
| 四平台仓库（同名 `property-ledger-fnos`） | GitHub `szboboxing` / Gitee `nas3000` / CNB `szjack` / GitCode `szboboxing`（分支：GitHub/GitCode=main，Gitee=master） |
| 发布暂存区 | `D:\Data\TeleAgent的工作空间\.temp\publish\property-ledger-fnos\`（发布脚本 `publish-134.mjs`，凭据 `.creds.env`） |

## 2. 项目结构（改代码前先看）

- `src/handler.js`：全部后端业务（CRUD、登录会话、export / import / backup_to_nas / **import_asset** 等 action）。
- `runtime/`：fnOS 适配层。`env.js` 装配 env（DB/BUCKET/ASSETS/BACKUP）；`d1.js`=node:sqlite；`r2.js`=收款码目录；**`assets.js`=静态资源（v1.3.4 支持数据目录 assets/ 覆盖）**；`backup.js`=NAS 备份；`http.js`=HTTP 兼容。
- `public/index.html`：单页前端（账单图 canvas、备份恢复 UI、账单图背景切换）。
- `public/bill-bg-*.jpg`：21 张背景图（随机 20 + 云彩 1，随机风格每次随机选图）。
- `fpk/`：打包目录（manifest、cmd、wizard、config、app/server 副本）。**改完 src/public/runtime 必须同步到 `fpk/app/server/` 再打包**。
- `db/schema.sql`、`db/seed.sql`；`server.js` 入口（网关 Unix Socket + 可热切换端口）。

## 3. v1.3.4 关键实现（背景图进备份，别改坏）

- 快照新增 `snap.assets.images = [{name, contentType, size, dataUrl}]`；`packAssetsForBackup()` 扫描 ASSETS（数据目录 `assets/` 优先于安装包 `public/`）。
- 恢复：前端先 `import` 数据（剔除 assets，请求体约 253KB），再逐张 `POST import_asset`（单张 < 8MB，避免超 MAX_INPUT）。
- 恢复写入数据目录 `<pkgvar>/assets/`，**跨应用升级保留**；读取时优先 userDir（`runtime/assets.js` 的 locate/listNames/readRaw/writeRaw）。
- 约束：`MAX_INPUT = 8MB` 不变；单资源文件上限 12MB；文件名白名单 `bill-bg-*.{jpg,jpeg,png,webp}`。

## 4. 构建 / 签名 / 发布流程（照做即可）

1. 改 `src/`、`public/`、`runtime/` → 同步到 `fpk/app/server/`（参考 `.temp/sync-bump-134.mjs`）。
2. 升版本：`fpk/manifest`（version + changelog，**必须 Node 以 UTF-8 写**，PowerShell GBK 会乱码导致升级失败）、`package.json`、`public/index.html` 的 `APP_VERSION`。
3. 打包签名（签名只在 NAS）：Windows 打 tar → SFTP 到 1 号机 `/tmp/plsign` → `HOME=/vol1/@devcert-szbboxing fnpack build --directory /tmp/plsign/fpk` → 下载 `dist/property-ledger-X.Y.Z.fpk`。脚本：`.temp/nas-deploy-127.mjs upload|build|fetch`。
4. 开发者中心 `https://developer.fnnas.com/console/apps/app_c064ae717d1e1955`（登录 145105@qq.com）：「新版本」上传 fpk → 填审核说明 → 提交审核。
5. 四仓库发布：`.temp/publish/.creds.env`（GitHub/Gitee/CNB/GitCode 令牌，勿提交仓库）→ `node .temp/publish/publish-134.mjs`（改脚本内版本号即可复用）。

## 5. 测试机与访问

| 机器 | 地址 | 说明 |
|------|------|------|
| 1 号机 | `192.168.8.4`（fnOS 5666，应用 8899） | 主测试机 |
| 2 号机 | `172.16.12.88`（fnOS 5666，应用 8899） | 全新安装测试机 |

- 应用数据目录：`/vol1/@appdata/property-ledger/`（data.db、qr/、**assets/**、backups/）。
- **升级红线：严禁 SSH 手动杀进程或 nohup 启动**（TRIM_PKGVAR 丢失会在 `.data/` 建空库、仪表盘全零）；升级/重启一律走 fnOS 应用中心 UI。
- 升级前可预置背景图：`sudo cp /vol1/@appcenter/property-ledger/server/public/bill-bg*.jpg /vol1/@appdata/property-ledger/assets/ && chown -R propertyledger:propertyledger …`（两台已预置）。
- 1.3.4 升级包已放两台 `/vol1/1000/property-ledger-1.3.4.fpk`。
- SSH 密码、NAS 凭据不在本文档（使用方自行保存，勿写入仓库）。

## 6. 已验证 & 待办

- **已验证**：v1.3.4 本地双实例「换机恢复」21 项全过（数据一致、21 张背景图逐字节一致、QR 恢复、非法文件名/dataUrl 被拒）；浏览器导入流程（确认框 21 张 → 恢复 → 登录数据正确）；开发者中心已提交审核。
- **待办**：① 审核通过后两台 NAS 手动升级 1.3.4 并验证（升级后点「一键备份」确认备份文件约 30MB 且含 21 张图；「从备份恢复」到 2 号机验证背景图）；② ARM 版本缺口；③ `put` 接口部分更新仍为全列回写（NOT NULL 报错遗留问题，可顺手修）。

## 7. 凭据与红线速查

- 四平台令牌：本地 `.temp/publish/.creds.env`（GitHub/Gitee/CNB/GitCode），**勿提交到仓库**。
- 开发者签名证书：`dist/developer.crt`；签名私钥在 1 号机 `/vol1/@devcert-szbboxing`。
- manifest 用 Node UTF-8 写；PowerShell 5.1 不用 `&&`；路径反斜杠不要写进 `node -e`（写成 .mjs 文件）。
- 备份 JSON 含登录密码哈希，提醒用户妥善保管。

> AI生成