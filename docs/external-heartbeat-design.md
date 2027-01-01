# 域外心跳监控方案 · 设计文档

> 版本 v1.0 · 2026-11-20
> 适用对象：本地自建 5 节点（Ubuntu / Arch / PVE / iStoreOS / Z4Pro）
> 目标：解决「整网故障时零告警」这一单点缺陷

---

## 1. 问题定义

### 1.1 现状

Beszel Hub 部署于 Z4Pro（<NAS_IP>:8091），与全部被监控节点处于同一局域网。

| 故障类型 | Beszel 能发现 | 用户能收到 | 根因 |
|---|---|---|---|
| 单容器 / 单机挂掉 | 是 | 是 | Hub 与目标同网，链路完好 |
| 主路由 / 交换机故障 | 否 | 否 | Hub 自身失联，无实体产生告警 |
| 宽带中断 | 否 | 否 | 同上 |
| 停电 | 否 | 否 | 同上 |

结论：这不是 Beszel 的功能缺陷，而是**观察者与被观察者共用同一个故障域**。任何部署在局域网内的告警系统，在网络或电力中断时都必然沉默。

### 1.2 设计原则

1. **故障域隔离**：发出「你死了」这条消息的实体，必须不在被观测的故障域内。
2. **沉默即信号**（dead man's switch）：不依赖被监控方主动报错，而是依赖「该来的消息没来」。这是唯一能覆盖断电、断网、死机的机制。
3. **入站最小化**：优先出站推送，避免依赖公网 IP、DDNS、端口映射、隧道——每引入一个入站依赖，就多一个故障点。
4. **探测下沉**：把服务级健康检查放在本地执行，只把「结论」推出去。这样无需任何入站通道，也能知道具体哪个服务挂了。
5. **告警可自证**：告警通道本身必须有周期性自检，否则会出现「监控正常但没人收到」的静默失败。

---

## 2. 架构

```
┌───────────────────────── 故障域 A：家庭网络 ─────────────────────────┐
│                                                                     │
│  iStoreOS      ──┐                                                  │
│  Ubuntu        ──┤                                                  │
│  Arch          ──┼──► collector（本地健康检查）──► 心跳上报 ────────┼──┐
│  PVE           ──┤        │                                          │  │
│  Z4Pro         ──┘        └──► Beszel Hub（明细/历史/曲线，不承担告警）│  │
│                                                                     │  │
└─────────────────────────────────────────────────────────────────────┘  │
                                                                          │  HTTPS 出站 60s
┌───────────────────────── 故障域 B：域外哨兵 ─────────────────────────┐◄─┘
│                                                                     │
│  接收端点 /hb ──► 状态机（连续 3 次缺失判 DOWN）──► 告警聚合        │
│       │                    │                          │             │
│       └──► 存储（节点表 / 心跳表 / 状态表 / 告警日志）  │             │
│                                                       ▼             │
│                                          通道链：企微 → Telegram    │
│                                                  → Bark → 邮件      │
│                                                       │             │
│  静态状态页 /status（可选，供外出查看）                │             │
└─────────────────────────────────────────────────────────────────────┘
```

三层职责划分：

| 层 | 承担者 | 回答的问题 | 失效时的后果 |
|---|---|---|---|
| L3 存活（心跳） | 域外哨兵 | 「这台机器 / 整个网络还活着吗」 | 无告警——故为必需层 |
| L7 健康（载荷检查） | 本地 collector + 域外哨兵 | 「哪个服务挂了」 | 只知道失联，不知原因 |
| 明细与历史 | Beszel Hub | 「过去 7 天 CPU / 内存 / 磁盘趋势」 | 无历史曲线，不影响告警 |

**Beszel 保留，但降级为「本地可观测性面板」，不再作为唯一告警源。**

---

## 3. 方案对比

| 方案 | 原理 | 需公网入口 | 需 DDNS | 能发现整网断线 | 能发现单服务故障 | 免费性 | 主要缺陷 |
|---|---|---|---|---|---|---|---|
| **A 心跳上报（推荐）** | 域外被动收心跳，静默超时即告警 | 否 | 否 | 是 | 是（载荷内检查结果） | 完全免费 | 三种死法在哨兵侧表现一致，需辅助手段区分 |
| **B IPv6 DDNS + 主动探测** | 域外定时访问 `https://[v6]:port` | 是（IPv6 入站） | 是 | 是（全红） | 是 | 免费 | 观测点需有 IPv6 出口（多数 serverless 没有）；家宽 IPv6 前缀会变；80/443 入站常被封 |
| **C Cloudflare Tunnel + 探测** | cloudflared 出站建隧道，暴露 hostname | 否（隧道出站） | 否 | 是 | 是 | 免费 | 隧道主机单点；国内出站到 CF 不稳；CF Access 会拦探测请求 |
| **D GitHub Actions 定时 curl** | Runner 定时访问 | 是 | 视情况 | 是 | 是 | 免费 | cron 最小 5 min 且常延迟 5–30 min；公共仓库约 60 天无提交后定时工作流自动停用 → **不可作主监控** |
| **E healthchecks.io** | A 的现成实现 | 否 | 否 | 是 | 弱 | 免费版 20 checks | 数据托管第三方；国内访问一般；自建则与故障同域，失去意义 |
| **F 备用 WAN（4G/5G）** | 主宽带断时走蜂窝继续上报 | 否 | 否 | 是，且保留明细 | 是 | 需流量卡 | 有持续成本，非纯软件方案 |

### 3.1 关于 IPv6 + DDNS 的工程定位（重要）

用户现有条件：有 IPv6，可做 DDNS。但必须区分两种用途：

**用途一：人看状态页 —— 可行，推荐**

- 手机蜂窝网络（移动 / 电信 / 联通 4G/5G）普遍分配 IPv6，可直连 `https://[240e:...]:8443/status`。
- 适合「出门在外想看家里什么情况」，零成本、零隧道。
- 前缀变化处理：运营商 IPv6 前缀随 PPPoE 重播 / DHCPv6 租约变化（常见 24h–7d）。用 ddns-scripts 监听 `ip -6 addr` 变化，通过 Cloudflare API 更新 AAAA 记录。
- TLS：80 端口入站常被家宽封禁，Let's Encrypt 无法走 HTTP-01。改用 **DNS-01 验证签发通配符证书**。
- 防火墙：IPv6 无 NAT，暴露即公网可达。只放单一高位端口（8443 之类） + 静态只读状态页 + 访问令牌，管理面板绝不放行。

**用途二：机器主动探测 —— 受限，不建议作为主路径**

三个硬约束：

1. **观测点缺 IPv6 出口**。腾讯云 SCF 默认仅 IPv4 出网；Cloudflare Workers 的 `fetch()` 不支持 IPv6 字面量地址。想用 IPv6 主动探测，观测点必须自己有 IPv6（Oracle Cloud 免费 ARM 实例、或第二地点的设备）。
2. **前缀漂移导致假阴性**。DDNS 更新有延迟（TTL + 脚本周期），前缀刚变的那几分钟探测必然失败。
3. **无法用 80/443**，且家宽 IP 变更后探测端缓存会拖后腿。

**结论：IPv6 DDNS 是「给人看的通道」，不是「给机器告警的通道」。告警的可靠性不应建立在动态公网地址之上。**

### 3.2 关于 GitHub Actions

不适合作为主监控，原因有三：

- `schedule` 触发是尽力而为，官方明确说明高峰期延迟可达数十分钟；无法保证「5 分钟内发现断网」。
- 公共仓库的定时工作流在长期无提交后会被自动停用（约 60 天），会产生最危险的静默失败。
- 免费 Runner 分钟数对私有仓库有限额。

可选的正确用法：作为**第二观察者**每天跑一次，交叉验证哨兵自己是否还活着（见 §8.4）。

---

## 4. 推荐方案：心跳 + 载荷健康检查

这是本方案的默认路径，**在 CGNAT / 无 IPv6 / 无 DDNS / 无域名的环境下 100% 可用**，且是唯一做到这一点的方案。

### 4.1 核心思想

哨兵不需要「够得着」被监控方。它只需要知道：**该来的消息有没有来**。

心跳包的载荷里携带本地各项检查的结论，于是「服务级可见性」也不需要入站通道：

- 心跳到达 → 机器活着；载荷里 `trek: false` → 服务挂了，可以精确告警。
- 心跳不到 → 机器 / 网络 / 电力之一出问题，按缺失节点数推断范围。

### 4.2 心跳协议

**端点**：`POST https://<sentinel>/hb`

**请求头**：
```
Content-Type: application/json
X-Node-Id: z4pro
X-Signature: hmac-sha256(secret, body)
```

**载荷**：
```json
{
  "node": "z4pro",
  "seq": 12873,
  "ts": "2026-11-20T18:30:00+08:00",
  "boot_id": "9f2c7a1e",
  "uptime_s": 38211,
  "wan": "up",
  "checks": [
    {"id": "beszel",  "ok": true, "ms": 12},
    {"id": "trek",    "ok": true, "ms": 45},
    {"id": "docker",  "ok": true, "n": 14},
    {"id": "disk",    "ok": true, "pct": 61}
  ]
}
```

**字段语义**：

| 字段 | 用途 |
|---|---|
| `seq` | 单调递增，用于识别重放与乱序 |
| `ts` | 客户端时间。哨兵应校验与自身时间偏差 < 10 min，超差丢弃并计数 |
| `boot_id` | 与上次不同 → 该节点重启过（区分「断电重启」与「网络抖动」） |
| `uptime_s` | 恢复时若 `uptime_s < 300`，判定为刚上电，而非网络恢复 |
| `wan` | 由 iStoreOS 上报自身 WAN 状态，用于交叉判断 |
| `checks` | 本地健康检查结论，哨兵无需回连即可评估服务级状态 |

**响应**：`200 {"ok":true,"state":"UP"}`；鉴权失败 `401`；限流 `429`。

### 4.3 上报端实现要点

| 平台 | 落地方式 |
|---|---|
| Ubuntu / Arch / PVE | `systemd timer`（`OnUnitActiveSec=60s`），脚本用 curl |
| iStoreOS（OpenWrt） | `/etc/crontabs/root` 每分钟一条；另加 `/etc/hotplug.d/iface/` 钩子，WAN 状态变化时立即上报一次 |
| Z4Pro（群晖 DSM） | 控制面板 → 任务计划 → 用户定义的脚本，每 1 分钟 |

脚本必须遵守的四条：

1. `--max-time 5`，避免网络半死状态把定时器拖住。
2. `--retry 2`，本地抖动由客户端吸收，减少假阳性。
3. 短期失败**不排队补发**——补发旧 `ts` 的心跳会污染状态判定；靠哨兵侧「连续 3 次缺失」容错即可。
4. 上报失败只写本地日志，不弹告警（本地告警无用，因为网络已断）。

### 4.4 哨兵状态机

状态：`UNKNOWN` / `UP` / `DOWN` / `MAINT` / `FLAPPING`

| 当前 | 事件 | 迁移 | 动作 |
|---|---|---|---|
| UNKNOWN | 收到首个心跳 | UP | 记录基线，不发通知（或发「节点接入」） |
| UP | `now - last_seen > 阈值` | DOWN | **告警**，记录 `down_since`，写入告警日志 |
| DOWN | 收到心跳 | UP | **恢复通知**，正文含中断时长、`boot_id` 是否变化 |
| MAINT | 任意 | 维持 | 不告警，仅记录；窗口到期自动回 UP |
| 任意 | 10 min 内翻转 ≥ 3 次 | FLAPPING | 暂停单条告警，改发 1 条汇总，等待稳定 |

**告警聚合**（关键）：同一轮扫描中若有 ≥ 2 个节点判 DOWN，合并为一条「疑似整网故障」，正文列出静默节点清单，而不是发 N 条独立告警。否则一次停电会刷 5 条。

### 4.5 判定参数

| 参数 | 建议值 | 理由 |
|---|---|---|
| 心跳间隔 | 60 s | 5 节点 = 7200 次/天，各免费额度均够 |
| 节点判定阈值 | 180 s（3 次缺失） | 吸收跨境链路与运营商抖动 |
| 哨兵扫描周期 | 60 s | 与心跳间隔一致，检测延迟上限 ≈ 阈值 + 60 s |
| 单 check 失败判定 | 连续 3 次 | 避免瞬时 5xx 触发误报 |
| 恢复确认 | 1 次成功即恢复 | 恢复通知不敏感，宜快 |
| 告警重试 | 3 次，5 s / 30 s / 120 s | 通道侧限流或瞬时故障 |
| 维护窗口 | 手动开启，上限 4 h，到期自动解除 | 防止忘记关闭导致永久静默 |
| 时间偏差容忍 | ±10 min | 客户端时钟漂移保护 |

### 4.6 存储模型（D1 / SQLite / Redis 通用）

```sql
-- 节点注册
CREATE TABLE nodes (
  id          TEXT PRIMARY KEY,
  label       TEXT,
  secret_hash TEXT,
  threshold_s INTEGER DEFAULT 180,
  enabled     INTEGER DEFAULT 1
);

-- 心跳（按需保留 7 天，定期清理）
CREATE TABLE heartbeats (
  node_id  TEXT,
  ts       INTEGER,
  boot_id  TEXT,
  uptime_s INTEGER,
  payload  TEXT,
  PRIMARY KEY (node_id, ts)
);

-- 节点级状态机
CREATE TABLE node_state (
  node_id    TEXT PRIMARY KEY,
  state      TEXT,       -- UNKNOWN/UP/DOWN/MAINT/FLAPPING
  since      INTEGER,
  last_seen  INTEGER,
  last_seq   INTEGER,
  boot_id    TEXT,
  notified   INTEGER     -- 0/1，去重用
);

-- 服务级状态机
CREATE TABLE check_state (
  node_id  TEXT,
  check_id TEXT,
  state    TEXT,
  since    INTEGER,
  fails    INTEGER,
  PRIMARY KEY (node_id, check_id)
);

-- 告警流水（用于复盘与「告警通道自检」）
CREATE TABLE alerts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER,
  node_id TEXT,
  kind    TEXT,   -- DOWN/RECOVER/CHECK_FAIL/PARTIAL/DAILY
  channel TEXT,
  ok      INTEGER,
  detail  TEXT
);
```

---

## 5. 告警通道：多通道冗余

### 5.1 通道链

| 优先级 | 通道 | 协议 | 成功判定 | 备注 |
|---|---|---|---|---|
| 1 | 企业微信群机器人 | HTTPS POST | HTTP 200 **且** `errcode == 0` | 国内最可靠；群机器人限 20 条/分钟 |
| 2 | Telegram Bot | HTTPS POST | HTTP 200 且 `ok == true` | 需出站可达；作境外冗余 |
| 3 | Bark（iOS） | HTTPS POST | HTTP 200 | 开源，可自建 server |
| 4 | QQ 邮箱 | SMTP 465 / HTTP API | SMTP 250 | **仅当哨兵运行在有 SMTP 出口的环境** |

**平台相关约束**（必须写进实现）：

- **Cloudflare Workers 无法直连 SMTP**（无 `net` 模块，虽 `cloudflare:sockets` 支持 TCP + TLS，但实现 SMTP STARTTLS 成本高且脆弱）。若哨兵选 Worker，第 4 通道必须换成 HTTP 类（Bark / Server酱 / 邮件 API 服务）。
- **腾讯云 SCF 默认封禁 25 端口出站**，SMTP 必须走 465/587。
- 因此：**若要求「邮件作为冗余通道」，哨兵优先选 SCF 或自有 Linux 主机，而非 Cloudflare Workers。**

### 5.2 降级逻辑

```
for ch in [wecom, telegram, bark, mail]:
    if send(ch, msg) succeeds:
        log(ok=1); break
    else:
        log(ok=0, ch)
if all failed:
    mark status page as "告警通道全不可用"
    # 不静默失败——这是最危险的状态
```

### 5.3 告警正文模板

**整网失联（聚合）**
```
[DOWN] 疑似整网故障
静默节点: 5/5（ubuntu, arch, pve, istoreos, z4pro）
最后心跳: 18:27:03（3 分 42 秒前）
推断: 出口中断 / 停电 / 主路由故障
```

**单节点失联**
```
[DOWN] z4pro 失联
最后心跳: 18:27:03（3 分 42 秒前）
同期在线: 4/5 → 单节点故障
上次告警: 无
```

**服务异常**
```
[CHECK] trek 健康检查失败
节点: z4pro（心跳正常）
失败次数: 3 次（连续 2 分 10 秒）
最后成功: 18:26:51
```

**恢复**
```
[RECOVER] z4pro 已恢复
中断时长: 7 分 12 秒
boot_id: 已变化 → 疑似断电重启（uptime 86s）
```

### 5.4 告警通道自检（监控的监控）

哨兵每天固定时间发一条日报：

```
[DAILY] 哨兵自检 2026-11-20 09:00
在线: 5/5 | 心跳总数: 7180 | 异常: 0
通道: 企微 OK / Telegram OK
```

**这条日报收不到，就说明告警通道已死，需要人工介入。** 没有这一条，多通道冗余等于没有。

---

## 6. 故障类型区分（进阶）

心跳的固有缺陷是「三种死法表现一致」。可用的区分手段：

| 手段 | 能区分什么 | 实现 |
|---|---|---|
| 多节点心跳 | 全静默 = 出口或停电；单点静默 = 该机故障 | 每台机器独立上报，哨兵统计静默节点数 |
| `boot_id` + `uptime_s` | 断电重启 vs 网络恢复 | 恢复时 `boot_id` 变且 `uptime_s < 300` → 曾断电 |
| iStoreOS `wan` 字段 | 出口是否本身正常 | 路由 WAN up 但其余节点静默 → 内网侧故障 |
| UPS | 停电 vs 断网 | 小容量 UPS + 上报 `on_battery` 事件；无 UPS 则二者在外部不可区分 |
| hotplug 即时上报 | 恢复时刻精度 | WAN 恢复瞬间立即发一包，不必等下一个 60 s |

建议顺序：**先做多节点心跳 + boot_id（零成本），UPS 作为可选升级**。

---

## 7. 安全

| 风险 | 措施 |
|---|---|
| 端点被刷 / 伪造心跳 | 每节点独立 secret + HMAC-SHA256 签名；校验 `seq` 单调递增 |
| 重放攻击 | 拒绝 `ts` 偏差 > 10 min 的包；同 `seq` 幂等丢弃 |
| 拓扑泄露 | 只接受 `node_id`，不接收也不存储内网 IP 明细；告警正文里的 IP 由哨兵侧配置注入 |
| 状态页被爬 | `/status` 需 Bearer Token；或仅返回聚合数字（5/5 在线）不含主机名 |
| IPv6 直暴露 | 只开单一高位端口，禁管理面板，DNS-01 签证书 |

---

## 8. 平台选型

### 8.1 三者对比

| 维度 | 腾讯云 SCF | Cloudflare Worker + D1 | healthchecks.io 免费版 |
|---|---|---|---|
| 费用 | 免费额度长期有效（约 40 万 GB·s + 100 万次调用/月） | 10 万请求/天；D1 约 10 万行写/天 | 20 个 check |
| 定时精度 | 1 分钟，稳定 | 1 分钟，稳定 | 各 check 独立周期 |
| 国内出站可达性 | **优** | 一般（workers.dev 可能间歇失败） | 一般 |
| 存储 | 需自备（COS / Redis / 或每次全量读表） | D1 内置，最省事 | 内置 |
| 邮件通道 | 可（SMTP 465） | **不可**（无 SMTP） | 可 |
| 自定义逻辑 | 完全自由 | 完全自由 | 受限于产品功能 |
| 运维成本 | 需处理腾讯云 IAM / 触发器配置 | 单文件部署，`wrangler deploy` | 近零 |

### 8.2 选型建议

- **要最快见效**：healthchecks.io 接 3 个关键节点，一小时跑通，先用起来。
- **要长期自持 + 自定义判定 + 状态页**：腾讯云 SCF 或 Cloudflare Worker 自己写，代码量约 150 行。
- **若「邮件必须作为冗余通道」**：排除 Worker，选 SCF 或自有 Linux 主机。
- **若要求「心跳与告警都不依赖境内云」**：Worker + D1，接受跨境抖动（靠 3 次容错吸收）。

### 8.3 存储选型注意

**Cloudflare 侧必须用 D1，不能用 KV。** KV 免费写额度约 1000 次/天；5 节点 × 60 s 心跳 = 7200 次/天，会直接超额。D1 免费写额度约 10 万行/天，留有一个数量级余量。

### 8.4 第二观察者（可选）

用 GitHub Actions 每天跑一次，请求哨兵的 `/health` 端点：

- 哨兵活着 → 正常结束。
- 哨兵 404 / 超时 → 说明哨兵自己挂了，用 Actions 的失败通知兜底。

这是「哨兵也会死」的兜底，不承担实时性职责。

---

## 9. 成本

| 项 | 费用 |
|---|---|
| 哨兵（SCF / Worker / healthchecks.io） | ¥0 |
| 存储（D1 / COS 小额） | ¥0 |
| 告警通道（企微 / Telegram / Bark / QQ 邮箱） | ¥0 |
| IPv6 DDNS + 证书（可选） | ¥0 |
| **合计** | **¥0**，唯一成本是首次配置与运维时间 |

---

## 10. 验收清单

部署后必须逐项演练，全部通过才算交付：

- [ ] 拔掉路由器 WAN，3–5 分钟内收到**一条**「疑似整网故障」（聚合，不是 5 条）
- [ ] 只关闭 Z4Pro，收到「单节点失联」，含最后心跳时间戳
- [ ] 停掉 TREK 容器，收到「服务 trek 异常」，同节点心跳不中断
- [ ] 恢复后收到 RECOVER，正文含准确中断时长
- [ ] 断网 30 分钟期间不重复刷屏（仅 1 条 DOWN）
- [ ] 维护窗口内重启某节点，不产生任何告警，窗口到期自动恢复
- [ ] 故意填错企微 webhook token，验证 Telegram / Bark 能接住
- [ ] 连续 3 天收到哨兵日报
- [ ] 断电重启后，RECOVER 正文正确标注「疑似断电」（`boot_id` 变化 + `uptime_s` 小）

---

## 11. 演进路线

| 阶段 | 内容 | 投入 |
|---|---|---|
| **P0** | 心跳 + 载荷检查 + 双通道告警 + 日报自检 | 半天 |
| **P1** | 状态机完善（FLAPPING / MAINT）+ 告警聚合 + `/status` 静态页 | 1 天 |
| **P2** | IPv6 DDNS 状态页（仅供外出查看）+ 证书 DNS-01 | 半天 |
| **P3** | UPS 接入 + 断电事件上报 | 视硬件 |

---

## 12. 三条被排除或降级的路径（记录理由）

1. **Cloudflare Health Checks / Load Balancing**：属付费产品，不符合「非商业项目只用绝对免费方案」的约束，排除。
2. **frp 自建隧道**：需一台公网 VPS，有持续成本；若确有服务级端到端探测需求，优先用 Cloudflare Tunnel（免费）或 Oracle Cloud 免费 ARM 实例。
3. **纯 GitHub Actions 监控**：调度精度与 60 天休眠机制使其无法承担实时告警职责，降级为第二观察者。

---

## 附录 A：心跳脚本骨架

```bash
#!/bin/sh
# /usr/local/bin/hb.sh  —— 每 60s 由 systemd timer / cron 调用
NODE="z4pro"
SECRET="<per-node secret>"
URL="https://<sentinel>/hb"

# 本地健康检查（结论化，不上报原始指标）
TREK=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:80/ || echo 000)
[ "$TREK" = "200" ] && TREK_OK=true || TREK_OK=false

BODY=$(printf '{"node":"%s","seq":%s,"ts":"%s","boot_id":"%s","uptime_s":%s,"checks":[{"id":"trek","ok":%s}]}' \
  "$NODE" "$(date +%s)" "$(date -Iseconds)" \
  "$(cat /proc/sys/kernel/random/boot_id | cut -c1-8)" \
  "$(cut -d. -f1 /proc/uptime)" "$TREK_OK")

SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')

curl -sS --max-time 5 --retry 2 -X POST "$URL" \
  -H 'Content-Type: application/json' \
  -H "X-Node-Id: $NODE" -H "X-Signature: $SIG" \
  -d "$BODY" >/dev/null 2>&1
```

## 附录 B：Cloudflare D1 vs 腾讯云 SCF 存储对照

| 需求 | D1 | SCF |
|---|---|---|
| 无状态偏好 | 内置 | 需 COS / Redis / TDSQL，均为额外组件 |
| 免费写入额度 | 充足（十万行/天量级） | 需评估所选存储的免费额度 |
| 冷启动 | 无 | 有（1 分钟定时触发下可忽略） |
| 实现复杂度 | 低 | 中（多一个存储组件要配） |

**结论**：若能接受跨境抖动，Worker + D1 的实现成本最低；若要求国内链路绝对稳定，SCF + 轻量外部存储（或直接用 SCF 自带的环境变量 + 每日聚合）更稳。
