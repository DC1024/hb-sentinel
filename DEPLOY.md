# 完整部署与验收指南 · hb-sentinel

> 适用场景：任意数量的 Linux 主机（Debian / Ubuntu / Arch / PVE）、OpenWrt 路由器与 NAS（群晖 DSM / 极空间 ZOS）。
> 前置条件：一个 Cloudflare 账号（免费版即可），以及一台用于运行 `wrangler` 的本地控制机（被监控服务器**不需要**安装 Node.js 或 Wrangler）。

---

## 第一步：确认域名与告警通道前置条件

1. **托管在 Cloudflare 的域名（强烈建议）**：`*.workers.dev` 在国内部分网络存在污染或超时，建议准备一个 NS 已托管至 Cloudflare 的域名：
   ```bash
   dig +short NS example.com | grep -i cloudflare
   ```
2. **至少一个告警通道**：
   - **企业微信**：群右上角 `...` → 群机器人 → 添加 → 复制 Webhook。
   - **Telegram**：`@BotFather` 创建 Bot 拿 Token，并获取 Chat ID。
   - **Bark**：iOS App 复制 Key。
   - **邮箱 SMTP-TLS（推荐作兜底）**：如 QQ / 163 邮箱开启 SMTP 后获取授权码（支持 465 隐式 TLS 与 587 STARTTLS）。

---

## 第二步：创建 D1 数据库并准备配置

在本地控制机操作：

```bash
cd hb-sentinel/worker
cp wrangler.toml.example wrangler.toml

npx wrangler login
npx wrangler d1 create hb-sentinel
```

将输出的 `database_id = "..."` 填入 `worker/wrangler.toml`。

---

## 第三步：初始化 D1 数据表结构

```bash
npx wrangler d1 execute hb-sentinel --remote --file=./schema.sql
```

预期包含 `nodes`、`node_state`、`check_state`、`container_state`、`events`、`settings` 共 6 张表及时间索引。`settings` 表用于存放控制台「巡检与通知策略」开关（`daily_report` / `auto_sweep`），无记录时默认全部开启；已有部署重复执行本语句即可完成升级，无需插入初始行。

---

## 第四步：写入运行密钥（Secrets）

所有密钥通过 `wrangler secret put` 加密存储在 Cloudflare，切勿写入 `wrangler.toml`：

```bash
# 必填：Web 管理控制台与状态页访问密码（建议 24 位以上随机字符）
npx wrangler secret put STATUS_TOKEN

# 通道按 企微 → Telegram → Bark → 邮箱 顺序降级，至少配置其中一组：
npx wrangler secret put WECOM_WEBHOOK

# Telegram（可选）
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID

# Bark（可选）
npx wrangler secret put BARK_KEY

# 邮箱 SMTP-TLS（可选，支持 465 / 587）
npx wrangler secret put SMTP_HOST        # 例：smtp.qq.com
npx wrangler secret put SMTP_USER        # 例：10001@qq.com
npx wrangler secret put SMTP_PASS        # 邮箱 SMTP 授权码（非登录密码）
# npx wrangler secret put EMAIL_TO       # 可选：收件人（逗号分隔），默认发给 SMTP_USER
# npx wrangler secret put SMTP_PORT      # 可选：默认 465；填 587 走 STARTTLS
# npx wrangler secret put EMAIL_ALWAYS   # 可选：填 1 表示前置通道命中时仍同步抄送邮件
```

---

## 第五步：部署 Worker 并绑定自定义域名

```bash
npx wrangler deploy
```

若实测 `*.workers.dev` 丢包或超时，在 `worker/wrangler.toml` 取消注释并填入你的域名：

```toml
routes = [
  { pattern = "hb.example.com", custom_domain = true }
]
```

再次执行 `npx wrangler deploy`，Cloudflare 会自动签发证书并配置 DNS 解析。

在各台被监控机器实测直连稳定性（强制 `-4` 可规避部分环境下 IPv6 偶发抖动）：

```bash
for i in 1 2 3 4 5 6 7 8 9 10; do
  curl -4 -s -o /dev/null -w '%{http_code} ' --max-time 5 https://hb.example.com/health
done; echo
```

期望 10 次全部输出 `200`。

---

## 第六步：注册节点

- **方式 A（Web 控制台，推荐）**：访问 `https://hb.example.com/`，使用 `STATUS_TOKEN` 登录 → 点击 **「+ 新增节点」**，保存后弹窗即可直接复制该节点的 `/etc/hb-agent.conf`。
- **方式 B（批量脚本）**：
  ```bash
  cd ..
  sh register-nodes.sh https://hb.example.com linux-app arch-box pve-host openwrt nas-main
  cd worker
  npx wrangler d1 execute hb-sentinel --remote --file=/tmp/hb-nodes.sql
  cat /tmp/hb-nodes.tokens
  ```

---

## 第七步：部署客户端

### 1. 标准 Linux（Ubuntu / Debian / Arch / Proxmox VE）

```bash
sudo install -m 755 hb-sentinel/agent/hb-agent.sh /usr/local/bin/hb-agent.sh

sudo tee /etc/hb-agent.conf >/dev/null <<'EOF'
SENTINEL_URL=https://hb.example.com/hb
NODE_ID=linux-app
NODE_TOKEN=<替换为该节点 Token>
TIMEOUT=4
CURL_FLAGS=-4
DOCKER_MON=auto
# DOCKER_IGNORE=one-off-job,temp-box
CHECKS=web|http://127.0.0.1:80/|200,302;disk|disk:/|85
EOF
sudo chmod 600 /etc/hb-agent.conf
```

> **PVE 宿主机实用检查项示例**：
> `CHECKS=pveproxy|https://127.0.0.1:8006/|200;pvedaemon|cmd:systemctl is-active --quiet pvedaemon|expect_zero;vm103|cmd:qm status 103 | grep -q running|expect_zero;ct101|cmd:pct status 101 | grep -q running|expect_zero;disk_root|disk:/|85`

本地试跑并安装 systemd 60 秒定时器：

```bash
sudo /usr/local/bin/hb-agent.sh --test

sudo install -m 644 hb-sentinel/agent/hb-agent.service /etc/systemd/system/
sudo install -m 644 hb-sentinel/agent/hb-agent.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hb-agent.timer
```

### 2. OpenWrt / iStoreOS 路由器

```bash
scp hb-sentinel/agent/hb-agent.sh root@<ROUTER_IP>:/usr/local/bin/
scp hb-sentinel/agent/hotplug-99-hb-agent root@<ROUTER_IP>:/etc/hotplug.d/iface/99-hb-agent

ssh root@<ROUTER_IP> 'chmod 755 /usr/local/bin/hb-agent.sh /etc/hotplug.d/iface/99-hb-agent'
```

写入 `/etc/hb-agent.conf`（`chmod 600`）并加入 cron：

```bash
echo "* * * * * /usr/local/bin/hb-agent.sh >/dev/null 2>&1" >> /etc/crontabs/root
/etc/init.d/cron restart
```

> 注：脚本内置标准 `PATH` 导出与 BusyBox `nc` 自动降级（无 `nc -z` 时自动改用 `curl --connect-only` 或 `/dev/tcp`），无需额外装包。

### 3. NAS（群晖 DSM / 极空间 ZOS）

- 若系统支持标准 `/usr/local/bin` 与 `systemd`（如极空间 ZOS），可与普通 Linux 相同部署（注意非 root 账户跑 Docker 需由 root 定时器调用 `hb-agent.sh`）。
- 若固件升级会重置 `/usr/local/bin`（如群晖 DSM 7），可将脚本放在持久目录（如 `/volume1/docker/hb-agent/`），在「任务计划」中添加每分钟执行的 `root` 任务：`HB_CONF=/volume1/docker/hb-agent/hb-agent.conf /volume1/docker/hb-agent/hb-agent.sh >/dev/null 2>&1`。

---

## 第八步：端到端验收清单

| 序号 | 演练动作 | 期望结果 |
| :--- | :--- | :--- |
| 1 | 全部节点运行 `--test` 并触发一次上报 | 控制台所有节点显示 `UP`，`containers` 数量与宿主机 `docker ps -a` 一致 |
| 2 | 停掉单台节点定时器 | 3–5 分钟内收到 1 条 `[DOWN] <节点> 失联` |
| 3 | 恢复该节点上报（或重启） | 收到 `[RECOVER]` 通知（含停机时长，重启时会标注 `boot_id` 变化） |
| 4 | 断开出口路由器 WAN / 断电模拟 | ≥2 节点同时静默时合并为 **1 条** `[DOWN] 疑似整网故障` |
| 5 | 停掉某个基线容器 | 连续 3 次异常后收到 1 条 `[CONTAINER]` 告警；控制台点「忽略」后恢复静默 |
| 6 | 删除本地临时 Token 文件 | `rm -f /tmp/hb-nodes.sql /tmp/hb-nodes.tokens` |
