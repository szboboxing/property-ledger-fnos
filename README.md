# 物业管理台账 · 飞牛 fnOS 版

房东的自动记账员，跑在你的飞牛 NAS 上：房产 / 租客 / 租约 / 账单 / 收款 / 经验库一站式管理。

本仓库是 [property-ledger-cloudflare](https://github.com/szboboxing/property-ledger-cloudflare) 的 **fnOS 独立移植版**：
业务逻辑与上游保持同源（MIT），运行时从 Cloudflare Workers 换成本地 Node.js，
数据库从 D1 换成单文件 SQLite，图片从 R2 换成本地目录，**数据 100% 保存在本机**。

## 架构

```
浏览器（public/index.html，零改动复用上游前端）
        │  fetch('api.php?...')（相对路径，天然兼容网关子路径）
        ▼
   ┌────────────────────┴────────────────────┐
   │ 飞牛统一网关 /app/property-ledger         │ 手机 / 公网 http://NAS:端口
   │        ↓ target/app.sock（Unix Socket）  │        ↓ TCP 0.0.0.0:端口
   └────────────────────┬────────────────────┘
        ▼
server.js（两个 http 实例，Node http ⇆ Web Fetch API 适配）
        ▼
src/handler.js（上游业务逻辑，16 个 action）
        │                │                │
        ▼                ▼                ▼
runtime/d1.js     runtime/r2.js    runtime/assets.js
(node:sqlite)     (本地 qr/ 目录)   (public/ 静态文件)
```

- 数据库：`TRIM_PKGVAR/data.db`（WAL 模式，重启/升级不丢）
- 收款码图片：`TRIM_PKGVAR/qr/`
- 会话密钥：安装时自动生成到 `TRIM_PKGETC/secret.key`，**用户无需手填**
- 登录限流：`转发IP + 用户名` 联合键（上游按 IP 计数在网关下会锁全站，已适配）
- **NAS 备份**：默认写入声明共享目录（`/vol1/@appshare/property-ledger/backups`，
  文件管理器可见）；可在设置里通过飞牛授权 API 选择任意目录；备份内打包收款码图片

## 访问方式

| 场景 | 地址 |
|---|---|
| 飞牛桌面图标 / 应用中心「打开」 | 统一网关 `/app/property-ledger/`（无需端口，走飞牛账号体系） |
| 局域网手机 / 平板 | `http://NAS地址:端口/`（端口安装时自选，默认 8899） |
| 公网 | 路由器端口映射到 `端口`，或反向代理；**建议只走 HTTPS** |

- 端口在安装向导里填写并写入 `TRIM_PKGETC/port.conf`，启动时读取；
  改端口 = 「应用设置 - 配置」里提交（**热切换，立即生效**），或直接改该文件后重启应用。
- 端口被占用时应用仍能启动，只是端口访问不可用，桌面图标照常打开。

> **公网暴露前必读**：端口监听的是明文 HTTP，登录密码在网络上不加密。
> 公网访问请在前面加一层 HTTPS 反向代理（飞牛反向代理 / Cloudflare Tunnel / frp + TLS 均可），
> 并设置强管理员密码（安装向导里可直接设置；留空则默认 `admin / admin123`，首次登录后请立即在「设置」中修改）。

## 视觉风格

| 风格 | 特征 |
|---|---|
| **莫兰迪插画（默认）** | 米白纸感底、深棕 1.5px 描边、灰绿 / 陶土橘点缀；图标统一为线性插画，图标块是米白小方块 + 硬投影 |
| 鎏金（原版） | 曜石黑 + 金色渐变玻璃，图标为 emoji |

- 切换钮在**明暗切换旁边**：顶栏两个小方块按钮、侧栏底部按钮、登录页右上角
- 风格与明暗相互独立，各自存 `localStorage`（`pl_style` / `pl_theme`）；未手动选择时默认莫兰迪、明暗跟随系统
- 图标实现：`public/index.html` 里的 `PL_ICONS` 把 emoji 映射成统一 SVG（深棕描边 + 灰绿/陶土橘低饱和填充），
  由 `MutationObserver` 在每次重绘后自动替换；切回鎏金时按 `dataset.plhtml` 还原 emoji

## 目录

```
├── src/handler.js        业务逻辑（源自上游，适配见 PATCHES.md）
├── runtime/              运行时适配层（d1 / r2 / assets / http / env / backup）
├── public/               前端单页（含 vendor/ 离线内置的飞牛 JS SDK）
├── db/                   schema.sql + seed.sql（默认管理员 admin / admin123；安装向导可自定义密码）
├── server.js             入口：本地开发 --port 8099；生产同时监听 app.sock 与用户端口
├── scripts/build-fpk.js  组装 fpk/app/server 并调用 fnpack
└── fpk/                  fnpack 打包工程（manifest / cmd / config / wizard / ui / 图标）
```

## 本地开发（任何装有 Node 22.5+ 的机器）

```bash
node server.js --port 8099 --data ./.data-dev
# 浏览器打开 http://127.0.0.1:8099/app/property-ledger/
# 默认管理员 admin / admin123，登录后请立即改密
```

首次启动自动建表并写入默认管理员；生产安装时向导填写的密码经 `PL_ADMIN_PASSWORD` 环境变量传入建库进程（仅首次建库生效，不落盘不写日志）；`.data-dev/` 可随时删除重来。

## 打包 & 上架

```bash
# 1. 组装 app/server
node scripts/build-fpk.js

# 2. 本地调试包（免签名）
node scripts/build-fpk.js --nosign     # 需 fnpack 在 PATH

# 3. 正式上架：需先完成开发者证书（fnpack cert import）
fnpack build --directory fpk
```

> 建议在 Linux/fnOS 设备上执行 fnpack 打包，保证 `cmd/*` 与 `start.sh` 的
> LF 换行和可执行位；打包前在设备上执行 `chmod +x fpk/cmd/* fpk/app/server/start.sh`。

### 签名（一次性配置）

```bash
# 生成私钥 + CSR（私钥只留本地，不上传任何地方）
openssl req -new -newkey rsa:2048 -nodes -keyout developer.key -out developer.csr \
  -subj "/CN=fnOS Development/O=fnOS/OU=P1"

# 到开发者中心上传 developer.csr，下载签发的 developer.crt，然后导入
export HOME=/vol1/@devcert-szbboxing   # fnOS 的 admin 没有 /home/admin，fnpack 需要可写 HOME
fnpack cert import -key ./developer.key -crt ./developer.crt
fnpack cert status
```

- 证书有效期一年，到期前重新签发（新私钥 + 新 CSR）再导入
- 上架材料（应用介绍、截图、隐私政策、审核说明）见 [`store/README.md`](store/README.md)

## 装机实测（测试机）

```bash
# 带向导的应用：用 env 文件传向导值（CLI 无人值守安装）
printf 'wizard_port=8899\n' > config.env
sudo appcenter-cli install-fpk /path/to/property-ledger.fpk --env ./config.env

# 或在应用中心手动上传安装，安装向导里填端口
# 桌面出现"物业台账"图标 → 走统一网关；同时 http://NAS:8899/ 可直接访问
```

> 升级同 CLI：`stop` → `uninstall` → `install-fpk`（CLI 卸载默认保留 `@appdata` 数据）。
> 从 1.1.8 及更早版本升级（应用中心）时会弹一次「访问端口」向导：老版本没有这个字段，
> 系统拿不到旧值会直接报环境变量错误，必须由升级向导补一次，保持 8899 即可。

## 与上游的差异

见 [PATCHES.md](PATCHES.md)。业务逻辑同源，上游更新时可手动 diff 合并。

## 许可

MIT（沿用上游），见 [LICENSE](LICENSE)。

> AI生成
