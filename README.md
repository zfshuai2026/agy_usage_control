# AGY Usage & Team Control (`agy-usage-control`)

面向内部项目团队的 **Antigravity 2.0 一体化零依赖原生插件（Unified Monorepo Plugin）**，100% 无删减整合以下三大核心能力：

1. **单机实时遥测与双栖胶囊底座（`antigravity-usage-monitor` v1.6.6 全量能力）**
   - 顶栏 / 输入框实时悬浮胶囊、右侧辅助栏五标签面板、流式生成速度（`tok/s`）、首字延迟（`TTFT`）、10 通道上下文窗口构成拆解、多代理与 Swarm 追踪、历史日历热力图、`.xlsx` 报表导出、跨端会话迁移、宿主翻译包与原生主题自适应；
   - 轻量响应式组件架构（基于 `defineComponent` 细粒度 DOM 补丁引擎），**0 第三方 npm 依赖**，绝不修改宿主 `app.asar`。
2. **团队共享额度核算、防篡改审计与双后端（`agy-family` v0.7.30 全量能力）**
   - 完整保留 `packages/core`、`packages/cli`、`packages/server-core`、`packages/server-node`（`Dockerfile` + SQLite 自托管）与 `packages/worker`（Cloudflare Workers + D1 + 全部 SQL Migrations、`wrangler.jsonc`）；
   - 完整保留步级里程表、`session.wipe` 删记录检测、`rate.underreport` 掉额换算率审计、`quota.outlier` 离群拦截、分叉历史去重、设备指纹、`426` 版本门禁与 `auto-lock` 双池独立 0-Token 超额拦截；
   - **插件级深度融合**：原生根目录 `hooks.json` + 内置 `skills/family/SKILL.md` 挂载 `PreInvocation` / `Stop`、单一 `statusLine` 双路桥接器、右侧面板第五标签 **「团队看板」**（双池共享余量、个人配额进度、成员排行、60s 一次性免密登录完整后台）及悬浮胶囊/CLI **「团队份额余量（`team_quota`）」** 槽位。
3. **配置文件驱动的 GitHub 静默资料同步模块（`sync/`）**
   - 挂载于常驻后台守护进程异步运行，0 Token 开销，绝不阻塞宿主启动；
   - 默认支持 HTTPS + PAT Token（独立 `0600` 凭证文件存储，自动继承插件内置网络代理，如 `127.0.0.1:10808`）、本机 `gh` 登录态与 SSH 密钥；
   - 支持单条目录映射配置 `pull-only`（`git ls-remote` 轻量轮询单向静默拉取）与 `bi-directional`（本地文件变更防抖 `pull --rebase` -> `commit` -> `push`）；
   - **防丢数据铁律**：所有 Git 子进程设严格超时（默认 15s），离线或代理未开时静默指数退避；双向合并冲突时**严禁 `reset --hard` 覆盖本地未同步修改**，自动创建并推送 `conflict-backup/<host>-<timestamp>` 备份分支，同时在面板与悬浮胶囊上亮起冲突提示。

---

## 目录结构

```text
agy_usage_control/
├── plugin.json                  # Antigravity 2.0 原生插件清单 (agy-usage-control)
├── hooks.json                   # 原生 PreInvocation (/family 零 Token + auto-lock) & Stop 钩子
├── mcp_config.json              # 常驻后台守护桥接与静默资料同步入口
├── pricing-catalog.json         # 模型定价与团队自有 Release 更新目录
├── skills/family/SKILL.md       # 内置 /family 技能说明
├── scripts/
│   ├── plugin-hook.mjs          # 钩子桥接器（自动礼让外部独立钩子防双跑）
│   ├── pack-release-zip.mjs     # 构建 dist/agy-usage-control.zip 发行包
│   └── bump-version.mjs         # agy-family 协议版本一致性校验
├── sync/                        # 零依赖 GitHub 静默资料同步引擎
│   ├── sync-config.example.json # 默认关闭的通用目录映射模板
│   ├── config-store.mjs         # 配置归一化与独立 0600 密钥存储
│   ├── git-runner.mjs           # 15s 超时、零落盘鉴权与代理穿透执行器
│   ├── mirror-engine.mjs        # pull-only / bi-directional 镜像与无损冲突备份分支保护
│   └── scheduler.mjs            # 跨进程文件租约、fs.watch 防抖与离线指数退避调度器
├── sidecars/panel/              # 五标签面板前端、双栖浮层与双线程热重载后端
├── packages/
│   ├── core/                    # agy-family 核心扫描器（READONLY 独立隔离）、账本与协议层
│   ├── cli/                     # agy-family CLI、钩子处理器与 statusLine 静默采样桥
│   ├── server-core/             # 团队看板服务端核心与防作弊引擎
│   ├── server-node/             # Docker + Node SQLite 自托管服务端
│   └── worker/                  # Cloudflare Workers + D1 服务端与全部 SQL 迁移
├── Dockerfile                   # 自托管服务端容器镜像构建
├── docker-compose.yml           # Docker Compose 一键编排
└── wrangler.jsonc               # Cloudflare Workers + D1 部署配置
```

---

## 构建、门禁校验与测试（Node.js >= 22.13，0 npm 依赖）

```bash
# 1. 重新打包前端经典脚本产物 (app.js / styles.css)
npm run build:panel

# 2. 运行前后端架构治理与 Bundle 一致性门禁
npm run check:panel

# 3. 运行 agy-family + 插件桥接 + GitHub 静默同步 + 团队面板 API 测试套件
npm test

# 4. 运行面板全量单元与回归测试套件
npm run test:panel

# 5. 打包一体化插件发行包 (dist/agy-usage-control.zip)
npm run pack:release
```

---

## 安全更新源机制

内置自更新器（`sidecars/panel/backend/updater/plugin-updater.mjs`）已锁定仅允许从团队自有仓库（默认 `zfshuai2026/agy_usage_control`）拉取 Release，彻底剔除上游原版仓库回退链路。可在面板 **「偏好设置 -> 常规 -> 版本更新 -> 团队更新源仓库」** 中修改为自定义 `owner/repo`，或清空保存以完全锁定禁用覆盖更新。
