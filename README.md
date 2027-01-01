# hb-sentinel · 域外心跳哨兵

> **无公网 IP、无 DDNS、无隧道，零成本跑在 Cloudflare Workers + D1 上的家庭实验室 / NAS 域外心跳与 Docker 基线哨兵。**

自建监控（如 Beszel / Uptime Kuma）最大的盲区是**与被监控服务器处于同一故障域**：一旦家宽断网、主路由死机或全屋停电，监控面板和告警通道会同时沉默，表现得就像“一切正常”。

`hb-sentinel` 用**出站心跳 + 探测下沉**把监控中枢放到 Cloudflare 边缘网络上，在 5 节点每分钟心跳 + 近百个 Docker 容器的场景下，稳态日均消耗仅占 Cloudflare 免费额度的 **~7%**。

---

## 核心特性

- **故障域彻底隔离**：被监控节点每 60 秒主动 `POST` 心跳到 Cloudflare Worker；连续超过阈值未上报即触发失联告警，无需公网 IP 或端口映射。
- **整网故障聚合**：≥2 台节点同时静默时自动合并为 1 条 `「疑似整网故障 / 断电 / 出口中断」`，避免一次停电狂刷多条告警；恢复时自动识别 `boot_id` 变化标注断电重启及中断时长。
- **Docker 全量自动基线（零手动维护）**：
  - `hb-agent.sh` 单次调用 `docker ps -a` 自动采集全部容器状态与 `HEALTHCHECK`。
  - 首次发现的 `running` 容器自动纳入基线；初始即 `exited` / `created` 的一次性容器只记档不误报，后续启动自动升格基线。
  - **稳态零 D1 写入**：容器状态未变化时不执行 D1 `UPDATE`，77+ 容器也完全不消耗额外写额度。
  - 支持 Web 控制台一键「忽略 / 恢复 / 纳入 / 移除」及本地 `DOCKER_IGNORE`。
- **服务/端口探活下沉**：支持 `http(s)://`（多状态码匹配如 `200,302`）、`tcp:host:port`（兼容 OpenWrt BusyBox 与无 `nc` 环境）、`disk:` 与 `cmd:`（如 PVE `qm status` / `pct status`）。
- **多通道降级 + 免费直连发信**：支持 **企业微信 → Telegram → Bark → SMTP-TLS 邮箱（465/587）** 逐级降级。邮箱通道基于 Cloudflare 官方 `cloudflare:sockets` 纯 JS 实现，支持 QQ / 163 邮箱，无需 MailChannels 或第三方付费邮件 API；可选 `EMAIL_ALWAYS=1` 抄送留底。
- **每日自检日报（可关闭）**：每天 09:00 CST 自动发送通道健康日报——**收不到日报 = 哨兵或通道异常**。可在控制台「巡检与通知策略」中一键关闭。
- **巡检策略可视化开关**：控制台可分别开关「每日自检日报」与「每分钟自动巡检」，配置持久化到 D1 `settings` 表，切换即时生效、无需重新部署；关闭自动巡检后仍保留「立即巡检」手动触发。
- **单文件零构建控制台**：Worker 内置蓝白管理控制台，支持在线增删节点、生成 `/etc/hb-agent.conf`、开关维护窗口、展开管理 Docker 容器与测试各告警通道。

---

## 架构与数据流

```text
  [Linux / PVE / NAS / OpenWrt]
   └─ hb-agent.sh (POSIX sh, 60s)
       ├─ 本机探测: HTTP / TCP / Disk / cmd (qm/pct)
       └─ Docker 采集: docker ps -a (全量状态 + health)
            │
            │  HTTPS POST /hb (纯出站，无需公网 IP)
            ▼
  [Cloudflare Workers + D1]
   ├─ handleHeartbeat(): DB.batch() 批量更新，稳态零额外写
   ├─ getSettings(): 读取 D1 settings 表，决定两个 Cron 是否执行
   ├─ Cron (* * * * *): 扫描静默节点，单点/整网聚合判活（可关闭）
   ├─ Cron (0 1 * * *): 发送每日自检日报（可关闭）
   └─ dispatch(): 企微 ──▶ Telegram ──▶ Bark ──▶ SMTP-TLS (465/587)
```

---

## 与常见监控方案对比

| 维度 | `hb-sentinel` | CF 主动拔测型（如 UptimeFlare） | 传统 Push（如 Healthchecks） | 局域网自建（如 Beszel） |
| :--- | :--- | :--- | :--- | :--- |
| **无公网 IP / CGNAT** | 原生支持（纯出站） | 不支持（需公网或内网穿透） | 支持 | 仅局域网 |
| **整网断电 / 断网感知** | 支持（聚合判定） | 仅能测暴露端口 | 需逐条独立配置 | 失明（同故障域） |
| **Docker 容器自动纳新** | 支持（基线 + 一键忽略） | 不支持 | 不支持 | 支持（但断网失明） |
| **客户端运行依赖** | `sh` + `curl` + `awk` | 无 | `curl` | 二进制 Agent |
| **月度成本** | **$0**（Cloudflare Free） | $0 | 免费额度受限或需自建 | 需自有服务器 |

---

## Cloudflare 免费额度占用实测

以 **5 台主机、60 秒心跳、共 77 个 Docker 容器** 实测：

| 资源项 | Cloudflare Free 上限 | `hb-sentinel` 稳态日消耗 | 占用率 |
| :--- | :--- | :--- | :--- |
| Worker 请求数 | 100,000 次/天 | ~7,200 次/天（心跳）+ 1,440 次（Cron） | **~8.6%** |
| D1 行写入 | 100,000 行/天 | ~7,200 行/天（容器稳态不写库） | **~7.2%** |
| D1 行读取 | 5,000,000 行/天 | ~20,000 行/天 | **< 0.5%** |

---

## 目录结构

```text
hb-sentinel/
├── worker/
│   ├── src/index.js            # Worker 主体 + 状态机 + SMTP 客户端 + Web 控制台
│   ├── schema.sql              # D1 表结构（6 张表 + 索引，含 settings 策略表）
│   └── wrangler.toml.example   # Wrangler 配置模板
├── agent/
│   ├── hb-agent.sh             # POSIX sh 客户端（Debian / Arch / OpenWrt / NAS 通用）
│   ├── hb-agent.conf.example   # 节点配置模板
│   ├── hb-agent.service        # systemd 服务单元
│   ├── hb-agent.timer          # systemd 60s 定时器
│   └── hotplug-99-hb-agent     # OpenWrt / iStoreOS WAN 热插拔秒级上报钩子
├── test/
│   ├── e2e.mjs                 # 端到端单元测试（内存 mock D1，零外部依赖）
│   └── preview.mjs             # 本地 Web 控制台预览服务
├── register-nodes.sh           # 命令行批量生成节点 SQL 与随机 Token
└── DEPLOY.md                   # 从零部署与验收演练完整指南
```

---

## 快速开始

### 1. 部署云端 Worker 与 D1

```bash
cd worker
cp wrangler.toml.example wrangler.toml

npx wrangler login
npx wrangler d1 create hb-sentinel
# 将输出的 database_id 填入 worker/wrangler.toml

npx wrangler d1 execute hb-sentinel --remote --file=./schema.sql
npx wrangler secret put STATUS_TOKEN     # Web 控制台与状态页管理密码
npx wrangler secret put WECOM_WEBHOOK    # 或配置 TG_BOT_TOKEN+TG_CHAT_ID / BARK_KEY / SMTP_*
npx wrangler deploy
```

> **中国大陆网络提示**：`*.workers.dev` 在部分网络存在 DNS 污染或连接超时，建议在 Cloudflare 绑定一个自定义域名（在 `wrangler.toml` 取消注释 `routes` 并配置 `custom_domain = true`），并在客户端设置 `CURL_FLAGS=-4` 避免双栈偶发抖动。

### 2. 注册节点并生成配置

登录 `https://<你的域名>/`（输入 `STATUS_TOKEN`）点击 **「+ 新增节点」**，界面会直接生成带独立 Token 的 `/etc/hb-agent.conf`；或用脚本批量导入：

```bash
sh register-nodes.sh https://hb.example.com linux-app nas openwrt pve
cd worker && npx wrangler d1 execute hb-sentinel --remote --file=/tmp/hb-nodes.sql
```

### 3. 在被监控机器部署客户端

```bash
sudo install -m 755 agent/hb-agent.sh /usr/local/bin/hb-agent.sh
sudo cp agent/hb-agent.conf.example /etc/hb-agent.conf
sudo chmod 600 /etc/hb-agent.conf
# 编辑 /etc/hb-agent.conf 填入 SENTINEL_URL / NODE_ID / NODE_TOKEN / CHECKS

# 本地自检（只输出 JSON 不发送）
sudo /usr/local/bin/hb-agent.sh --test

# Linux (systemd) 启用每 60 秒上报
sudo install -m 644 agent/hb-agent.service agent/hb-agent.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now hb-agent.timer
```

OpenWrt / iStoreOS 与群晖 / 极空间 NAS 的详细部署步骤见 [`DEPLOY.md`](./DEPLOY.md)。

---

## 巡检与通知策略开关

控制台首屏「巡检与通知策略」面板提供两个独立开关，均**即时生效、无需重新部署**：

| 开关 | 对应 Cron | 关闭后的行为 | 建议 |
| :--- | :--- | :--- | :--- |
| 每日自检日报（`daily_report`） | `0 1 * * *`（09:00 CST） | 不再发送日报，该次定时分支整体跳过；每分钟监控与故障告警不受影响 | 关闭后失去「收不到日报 = 哨兵异常」的自检手段 |
| 每分钟自动巡检（`auto_sweep`） | `* * * * *` | 不再自动判活、不再推送失联/服务/容器告警；心跳仍持续写入 D1 | 仅在维护期短暂关闭，日常保持开启 |

实现要点：Cron 定义仍保留在 `wrangler.toml`，由 `runSweep()` 在执行前读取 D1 `settings` 表决定是否运行。表为空时默认全部开启，因此升级已有部署只需补一次建表语句：

```bash
wrangler d1 execute hb-sentinel --remote --file=./schema.sql
wrangler deploy
```

对应 API（均需 `Authorization: Bearer <STATUS_TOKEN>`）：

```bash
# 读取当前策略
curl -H "Authorization: Bearer $TOKEN" https://hb.example.com/api/settings

# 关闭每日自检日报
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"daily_report":false}' https://hb.example.com/api/settings
```

`/api/overview` 返回值中也包含 `settings` 字段，供控制台渲染开关状态；`POST /api/sweep`（「立即巡检」按钮）不受开关限制。

---

## 本地测试与 UI 预览

```bash
# 运行端到端全链路测试（内存 Mock D1 + Mock SMTP）
node test/e2e.mjs

# 启动本地预览台（默认监听 http://127.0.0.1:18100，令牌 demo-admin-token）
node test/preview.mjs
```

---

## 协议

[MIT License](./LICENSE)
