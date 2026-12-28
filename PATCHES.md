# 与上游的差异记录（PATCHES）

业务逻辑文件 `src/handler.js` 来自上游
[property-ledger-cloudflare](https://github.com/szboboxing/property-ledger-cloudflare)
的 `src/index.js`（commit 2026-12，MIT），仅做以下最小适配。

## 1. 登录限流键（`handleApi` → `login`）

- **上游**：`const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0'`，
  `login_fails` 表按 IP 计数，10 次 / 10 分钟。
- **问题**：走飞牛统一网关后，应用的远端地址恒为 `127.0.0.1`，
  按 IP 计数会变成"任何人连续输错 10 次，全站所有用户一起被锁"。
- **适配**：改为 `真实来源IP + 用户名` 联合键（新增 `clientIpKey()`），单账号暴力尝试只锁该账号。
  - 网关转发：socket 恒为 `127.0.0.1`，退回读 `CF-Connecting-IP / X-Forwarded-For / X-Real-IP`；
  - 端口直连（含公网映射）：`runtime/http.js` 把 socket 真实地址写入 `x-pl-socket-ip`，
    `clientIpKey()` 优先采用它，**不再受伪造 `X-Forwarded-For` 影响**。
- **验证**：本地实测——同一用户名错 10 次后提示"尝试过于频繁"，
  其他用户名仍正常收到"账号不存在"；端口直连时每次带不同 `X-Forwarded-For` 伪造头，
  第 11 次仍被锁，证明伪造无效。

## 2. 收款码地址改相对路径（`upload_qr`）

- **上游**：返回 `/qr/pay_qrcode.png?v=...`（根路径绝对地址）。
- **问题**：统一网关部署下页面挂在 `/app/property-ledger/` 子路径，
  绝对地址会打到 NAS 根路径导致 404。
- **适配**：返回 `qr/pay_qrcode.png?v=...`（相对路径），根路径与子路径两种部署都成立。
- **验证**：本地实测上传后从 `/app/property-ledger/qr/pay_qrcode.png` 取回 200 / image/png。

## 3. 登录页背景动画导致桌面窗口内闪烁（`public/index.html`）

- **上游**：`.bg-deco i` 三枚大圆装饰带 `filter:blur(90px)` +
  `breathe 9s` 无限呼吸动画（transform:scale + opacity）；浅色主题另有
  `filter:blur(100px)` 覆盖规则。
- **问题**：飞牛桌面窗口以 iframe 加载应用，渲染常走软件合成；大面积模糊滤镜
  叠加持续变换动画会强制整视口反复重绘，表现为页面周期性"闪烁"
  （服务端日志证明页面仅加载一次，与后端无关）。
- **适配**：移除 `.bg-deco i` 上的 `filter:blur(90px/100px)` 与无限动画，
  改为静态 radial-gradient 装饰（radial-gradient 自带渐隐边缘，视觉几乎无损）。
- **保留**：卡片/弹窗的小半径静态 blur（10–28px）与一次性进场动画不受影响。

## 4. 收款码图片随备份打包（`export` / `import`）

- **上游**：备份快照只包含数据库内容，收款码图片存在 R2，**不在备份里**——
  换机或重装后恢复，收款码会丢，需要重新上传。
- **适配**：导出时把当前收款码读出并作为 `qrImage`（`data:...;base64`）写进快照；
  导入时若快照带 `qrImage`，写回本地存储并更新 `pay_qrcode` 引用。
- **边界**：图片缺失/非图片 dataURL/超过 5MB 时静默跳过，不影响数据恢复。

## 5. 备份写入 NAS 目录（`backup_to_nas` / `backup_info` / `set_backup_dir`）

- **上游**：只能在浏览器里下载 JSON，文件落在操作电脑上，NAS 上看不到。
- **适配**：
  - 默认目录 = `config/resource` 声明的共享目录 `property-ledger/backups`
    （NAS 上从 `TRIM_DATA_SHARE_PATHS` 解析，文件管理器中可见）；
  - 自定义目录：前端调用飞牛 JS SDK `pickUserFile({directory:true})` 让用户选择并授权，
    后端写入前做真实写探测；生产环境要求路径位于 `/vol*` 存储卷；
  - 原子写入（`.tmp` + rename），失败返回明确原因（不存在 / 不可写 / 未授权）。
- **依赖**：`manifest` 增加 `micro_app=true`，`config/resource` 声明
  `api-scope: ["trim.file.userAccess"]` 与 `data-share`。
- **前端**：离线内置 `@trimjs/web-app`（0.7.0，ESM 单文件）到 `public/vendor/`，
  宿主为独立浏览器时自动降级并提示。

## 6. 双监听：网关 socket + 用户自选端口（`server.js` / `fpk`）

- **背景**：只有网关时，手机或公网无法直接访问（网关需飞牛账号体系）。
- **适配**：
  - `manifest` 声明 `service_port=${wizard_port}`、`checkport=true`；
    `wizard/install` 收集端口（默认 8899，1024-65535），`cmd/install_callback`
    校验后写入 `TRIM_PKGETC/port.conf`，`cmd/main` 启动时读取并 `export APP_PORT`；
  - `wizard/upgrade` 同样收集端口：从 1.1.8 等没有该字段的版本升级时，
    系统拿不到旧值会直接报 `Something wrong with environment variables`，
    必须由升级向导补一次（已在真机复现该报错并验证修复）；
  - `server.js` 用**两个独立的 http 实例**分别监听 `app.sock` 与 `0.0.0.0:端口`
    （同一个 server 对象不能 listen 两次，否则报 `ERR_SERVER_ALREADY_LISTEN`）；
  - 端口占用时只记录错误、不退出进程，桌面图标访问不受影响；
  - 端口下根路径 `/` 直接可用（前端相对路径，天然兼容 `/app/property-ledger/` 子路径）。
- **验证**：真机实测——`ss -lnt` 见 `0.0.0.0:8899`；本机与外部均返回 200；
  改 `port.conf` 为 8898 并重启后端口随之切换；登录与数据在新版本重装后完好。
- **安全**：明文 HTTP，公网暴露必须套 HTTPS 反向代理（详见 README）。

## 7. 莫兰迪插画视觉层（`public/index.html`）

- **背景**：上游只有明暗两套鎏金配色，图标是 emoji，风格与飞牛桌面里的其他应用差异大。
- **适配**：
  - 新增 `html[data-style=morandi|gold]` 第三维度（与 `data-theme` 正交），
    莫兰迪在明/暗各有一套变量与组件覆盖：米白纸感底、深棕描边、灰绿 / 陶土橘点缀；
  - 图标统一：`PL_ICONS` 把 38 个 emoji 映射成线性 SVG（`stroke=currentColor` 深棕，
    灰绿 `#8E9C86`、陶土橘 `#C87F5C` 做低透明度点缀），`.ico/.ti/.e-ico/.btn/.theme-btn` 等容器统一替换；
    切回鎏金时用 `dataset.plhtml` 还原；
  - 切换钮放在明暗切换旁（顶栏 `#tbStyle`、侧栏 `#sbStyle`、登录页 `#loginStyle`），
    偏好存 `pl_style`，默认莫兰迪。
- **顺带修**：
  - 顶栏标题加 `min-width:0 + ellipsis`，窄屏 ≤560px 隐藏 `#tbUser`，
    否则多一个切换钮会把「仪表盘」挤成两行；
  - ≤920px 隐藏 `.page-head h2 / .sub`（顶栏已显示页面名），
    修掉手机端「仪表盘」标题上下重复出现两次的问题。
- **验证**：Playwright 实测明/暗 × 桌面/手机四个组合，以及切回鎏金后 emoji 与金色渐变完整还原、无控制台报错。

## 8. 在租状态与锚定账期（v1.2.1，行为修复）

- **问题 1（在租状态失效）**：上游判断生效租约用 `l.status === 'Active'`（字符串），
  但本版（与上游 D1 版一致）`status` 落库为整数 `0/1`——条件永远为假。
  房间页「在租/空闲」、租客列表「在租」、仪表盘「生效中租约」、房间删除守卫共 5 处全部失灵。
- **修复**：统一改为 `+l.status === 0`。
- **问题 2（账期从 1 号起算）**：上游出账引擎按自然月（`periodStart = 当月1号`），
  无视起租日——3 月 15 日起租，首期账单是「3-1~3-31」，与真实租期不符。
- **修复（锚定账期引擎）**：
  - `tryGetPeriod(lease, k)` 改为期号驱动：第 k 期 = `起租日加 k×周期个月` 至下锚点前一日；
    月末钳制（1-31 起租 + 2 月 → 2-28）；
  - 到期日 = 付租日在账期开始月（先付后住）；付租日早于起租日则顺延至下一月同日；
  - 递增租按账期首月计周年（2025-11-15 起租 → 2026-11-15 期起涨）；
  - 季付金额 = 账期覆盖的各自然月月租之和；
  - `anchorIndexFor()` 把旧账单按「periodStart 月份差 ÷ 周期」映射到期号，兼容历史数据；
  - `ensureBillsThrough` 除补建缺失期外，自动把未收款旧账单对齐到锚定账期；
    同期收敛为一张（未收款且无杂费的重复账单删除）；已收款 / 补录账单冻结不动；
  - 补录与租约修改重算预览同步改为期号判定（`coverMonths` 删除）。
- **验证**（本地构造 + NAS 真实数据）：
  - 2026-08-20 起租月付 → 账期 08-20~09-19 … 12-20~2027-01-19，到期日 = 各期 20 号；
  - 季付 4-10 起、付租日 5 号 → 账期 04-10~07-09，到期日顺延为 05-05；
  - 递增 100 → 满 1 年那期起 2600→2700；
  - 旧自然月账单：未收款被对齐 / 已收款原样冻结；插入重复期自动收敛；
  - 真实数据（2025-04-15 起租 21 期）首次打开即全部重排正确，已收款账单未受影响。

## 9. 富文本 XSS 三层防御（v1.2.5，审核安全反馈）

- **问题（审核退回）**：上游 `sanitizeRichHtml` 用 `document.createElement('div').innerHTML`
  解析不可信 HTML——`<img onerror>` 等事件处理器在属性被移除**前**就会执行；
  经验库内容可在其他用户 / 管理员打开时于其会话中执行脚本。
- **修复（三层防御）**：
  - **渲染端**：`sanitizeRichHtml` 改用 `new DOMParser().parseFromString(..., 'text/html')`
    独立文档解析——独立文档不加载图片、不执行脚本，事件处理器在清洗前不可能触发；
    标签白名单与属性过滤规则不变；`richTextToText` 同步改 DOMParser。
  - **服务端**：新增 `sanitizeRichHtmlServer`（Node 无 DOM，白名单正则深度清洗），
    挂在 `putValues`——`put` / `bulk_put` / `import` 所有写入路径统一拦截
    `knowledge.content`：移除 script/style 块、全部 `on*` 事件属性、
    `javascript:` / `vbscript:` / `data:text/html` 协议，白名单外标签剥壳。
  - **CSP**：`serveStatic` 对 HTML 响应生成随机 nonce 注入页面 3 个内联 `<script>`，
    下发 `Content-Security-Policy`（`script-src 'self' 'nonce-…'`，无 `unsafe-inline`；
    `object-src 'none'`、`base-uri` / `form-action` / `frame-ancestors` `'self'`）——
    注入脚本、内联事件处理器、`javascript:` 导航一律被浏览器拦截。
  - 工具栏「插入链接」增加协议白名单（http(s) / mailto）。
- **验证**：API 直注 `img onerror` / `script` / `iframe` / `svg onload` / `javascript:` 链接
  五类载荷全部被清洗（入库内容实测干净），CSP 拦截在浏览器 console 有实测记录；
  正常富文本（标题/加粗/列表/引用/链接/代码块）功能回归无影响。
- **注**：上游 JS 版（GitHub 四端）的 `sanitizeRichHtml` 同样用 `innerHTML` 解析，
  存在同类问题，待同步修复（fnOS 版先行）。

## 10. 安装向导自定义管理员密码（v1.2.6）

- **需求**：默认 `admin / admin123` 对公网暴露不安全；管理员密码应在安装时由用户自行设置。
- **实现**：
  - `wizard/install` 新增「管理员账号」步骤：`type: "password"` 字段
    `wizard_admin_password`（官方向导规范中的密钥类型，不明文显示），
    规则 `^$|^.{6,64}$`（留空 = 默认 admin123，或 6-64 位），**不设 required**；
  - `cmd/install_callback` 校验长度后经 `PL_ADMIN_PASSWORD` 环境变量传给
    `server.js --init-only` 子进程——**不进 argv、不落盘、不写日志**；
  - `runtime/env.js` `initDatabase`：仅在「首次建库 + 用户表为空」的 seed 分支里，
    用 `pbkdf2Hash`（`node:crypto.pbkdf2Sync`，格式与 `handler.js` 的
    `hashPassword` 完全一致：pbkdf2-SHA256 / 60000 轮 / 16 字节随机盐 / 标准 base64）
    重写 admin 的密码哈希；DB 已存在时（升级、重复 init）**一律不触碰已有用户**。
- **验证（本地 Node 24 实测）**：自定义密码建库后，pbkdf2Sync 与 handler.js 的
  WebCrypto 验证路径互通（登录可用）、默认 admin123 失效；未设密码走默认分支；
  二次 init 携带 `PL_ADMIN_PASSWORD` 不会覆盖已设密码；日志中不出现密码明文。
- **边界**：`wizard/upgrade` 不含密码字段——升级绝不重置用户已改过的密码。

## 11. 应用设置热改端口（v1.2.7）

- **需求**：访问端口不能只在安装时定死，要能在「应用设置 - 配置」里随时改。
- **实现**：
  - `wizard/config` + `cmd/config_init`（动态回填当前端口）定义配置表单，
    字段名沿用 `wizard_port`（官方要求稳定字段名）；`config_init` 的 stdout
    即表单 JSON，从 `TRIM_PKGETC/port.conf` 读当前值填进 `initValue`；
  - `cmd/config_callback`：校验 1024-65535 → 写回 `port.conf` →
    `pkill -USR1 -f 'property-ledger/server.js'` 通知服务进程（同应用用户，可直接发信号）；
  - `server.js` 新增 `SIGUSR1` 热切换：重读 `port.conf` → **先绑新端口、成功后再关旧端口**
    （无空窗；新端口被占用时保持旧端口并提示）。网关 socket 不受影响，桌面访问始终可用。
- **边界**：改到与自身网关无关的端口均生效；改回同值无操作；`config_init`
  读不到配置时回退默认 8899。升级安装不动 `port.conf`（upgrade_callback 仅在无值时补默认）。
- **验证**：真机实测（见第 6 节同款流程）：应用设置改 8898 → `ss` 见 8898 监听、8899 释放、
  HTTP 200；改回 8899 同样即时生效；期间飞牛桌面入口全程在线。

## 非补丁的运行时替换（不影响业务逻辑）

| 上游 | 本版 |
|---|---|
| Cloudflare Workers fetch 运行时 | Node http + Web Fetch API 适配（`runtime/http.js`） |
| D1（云 SQLite） | `node:sqlite` 单文件，`TRIM_PKGVAR/data.db`（`runtime/d1.js`） |
| R2 对象存储 | 本地目录 `TRIM_PKGVAR/qr/`（`runtime/r2.js`） |
| Static Assets | 本地 `public/`（`runtime/assets.js`） |
| `SESSION_SECRET` 手动 `wrangler secret put` | 安装时自动生成到 `TRIM_PKGETC/secret.key` |

> AI生成
