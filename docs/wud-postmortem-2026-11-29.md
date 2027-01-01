# WUD 自动更新导致 Z4Pro qBittorrent 服务异常降级故障复盘报告

- **故障节点**：`z4pro` (`<NAS_IP>`)
- **受影响服务**：`s6qbittorrentnewer` (qBittorrent WebUI `18083 -> 8080`) 及关联服务 `AutoBangumi`
- **发生时间**：`2026-11-29 04:01:44` (CST)
- **恢复时间**：`2026-11-30 01:18:36` (CST)
- **影响时长**：约 21 小时 14 分钟
- **当前状态**：已恢复至 `superng6/qbittorrent:5.3.1_v2.1.3` 并锁定版本与关闭 WUD 监控，哨兵检测 (`hb-sentinel`) 与 `AutoBangumi` 均已恢复正常；**`2026-12-01` 已完成全套根因治理（WUD `wud_zh-beta1.6` 内核级防降级前置门禁 + `ops 0.4.2` + Z4Pro 现网止血与 9.10.1 升级部署）**

> **2026-12-01 复核修订说明**：对照 Z4Pro 现网与源码核验后，本报告修正了 3 处细节（`watched_containers` 偏好表优先级机制、`wud-success-update.js` v0.4.1 真实行号及邮件正文受影响范围、Docker 回退镜像源实测状态），并补充了系统性防复发加固的最终落地验收结果。

---

## 一、故障摘要

`2026-11-29` 凌晨例行更新窗口期间，Z4Pro 上的 **WUD（What's Up Docker）** 检测到 `superng6/qbittorrent:latest` 存在新版本后，驱动 Docker 对 `s6qbittorrentnewer` 容器执行重建。由于 Docker 守护进程优先使用的镜像加速源在拉取瞬间触发限流（`toomanyrequests`），Docker 自动回退到备用端点并拉取到了构建于 **`2026-09-29`** 的旧版镜像（`qBittorrent v5.2.4`），从而将正在运行的 `qBittorrent v5.3.1` **意外降级**，原 `v5.3.1` 镜像也在重建后被自动清理。

由于 `qBittorrent v5.3.x` 已将配置文件迁移至 `MigrationVersion=8`（把 `HostHeaderValidation=false` 和密码哈希移入 `[WebUI]` 配置节），而降级后的 `v5.2.4` 无法识别 `[WebUI]` 节，导致：
1. **Host Header 校验重新生效**：宿主机通过 `http://127.0.0.1:18083/` 访问容器内 `8080` 端口时直接被拒绝，返回 **`401 Unauthorized`**，触发 `hb-sentinel` 连续告警；
2. **管理员密码失效**：旧版读取不到密码配置而生成临时随机密码，导致 `AutoBangumi`（`<AUTOBANGUMI_IP>`）持续认证失败、触发 qBittorrent 内存 IP 封禁并频繁报 `JSONDecodeError`。

---

## 二、故障发生完整过程（时间线）

### 1. 历史伏笔（退订未生效与连续更新）
- **`2026-09-21`**：在 `<DATA_ROOT>/Docker/S6Q/docker-compose.yml` 中移除了 `wud.watch=true` 标签（见同目录备份 `docker-compose.yml.bak-unwatch`），试图借助 WUD 配置中的 `WUD_WATCHER_LOCAL_WATCHBYDEFAULT=false` 将 `s6qbittorrentnewer` 移出自动监控；但容器镜像名仍保持无版本标签的 `superng6/qbittorrent`（隐式 `:latest`）。
- **实际状态（核实根因）**：并非 WUD 忽略了 `WATCHBYDEFAULT=false`，而是 WUD 汉化 fork 在 `/store/wud.sqlite` 中维护了持久化偏好表 `watched_containers`（`2026-09-21 05:35:24 UTC` 记录了 `s6qbittorrentnewer` 等 14 条 `watched=1` 勾选记录）。按 WUD 优先级规则 **`容器 label (wud.watch) > watched_containers 表 > WATCHBYDEFAULT`**，仅删除 `wud.watch=true` 会回落命中表内 `watched=1`，因此 WUD 仍继续监控 `s6qbittorrentnewer` 并启用 `watchdigest=true` 摘要跟踪。
- **`2026-11-26` ~ `2026-11-28` 04:01**：WUD 连续三天在凌晨 04:00 扫描并自动将 `s6qbittorrentnewer` 更新至当天的 `latest`（`v5.3.1` 系列，最新一次更新于 `11-28 04:01`，本地运行镜像构建时间为 `2026-11-27T16:36:11Z`，digest 为 `sha256:eb3e25e43dfd...`）。期间每次仅因容器重启造成哨兵短暂失败约 1 分钟，随后即自动恢复。

### 2. 故障触发与降级过程（`2026-11-29`）

| 时间 (CST) | 组件 | 事件详情 |
|---|---|---|
| `04:00:29` | WUD (`watcher.docker.local`) | 定时任务 (`0 4 * * *`) 启动，通过 `WUD_REGISTRY_HUB_URL=https://docker.1ms.run` 查询镜像，识别到 `superng6/qbittorrent:latest` 远端存在更新：目标 digest `3a12a10e621a`（构建时间 `2026-11-28T02:51:31Z`，对应 `5.3.1_v2.1.3`），高于本机 `eb3e25e43dfd`（`2026-11-27T16:36:11Z`）。 |
| `04:01:02` ~ `04:01:12` | WUD (`trigger.command.update`) | 触发自定义命令 `node /store/wud-success-update.js`。脚本启动后记录冷却标记 `2026/11/29 04:01:12`，随后随机错峰等待 `7137ms`，并在全局更新锁 `.wud-update.lock` 前等待 `agent2api` 更新完成。 |
| ~`04:01:43` | `wud-success-update.js` | `agent2api` 释放全局锁后，脚本获取锁并向 WUD API 发起 `POST /api/containers/<id>/triggers/docker/local`，驱动执行拉取与重建。 |
| `04:01:44.448` | WUD (`trigger.docker.local`) | 调用 Docker Engine 拉取 `superng6/qbittorrent:latest`。 |
| `04:01:45.588` | Docker Daemon (`dockerd`) | 按 `/etc/docker/daemon.json` 请求首个加速源 `https://<MIRROR_TOKEN>.d.1ms.run` 时遇到上游限流错误：<br>`Attempting next endpoint for pull after error: toomanyrequests: 上游限流，请稍后重试`。<br>Docker 自动切换到下一个镜像端点继续拉取。 |
| `04:01:49.325` | WUD / Docker Daemon | 从回退端点拉取到 `superng6/qbittorrent:latest`，但实际取得的镜像 digest 为 **`sha256:e906efeb4d66e10bc6df6036acf893592647f57e187082e8b6cdca2c8162bf06`**（`Image ID: f5588f40ee6d`，构建时间为 **`2026-09-29T01:05:39Z`**，版本为 `qBittorrent v5.2.4`）。 |
| `04:01:49` ~ `04:02:04` | WUD (`trigger.docker.local`) | 停止并删除原 `v5.3.1` 容器 (`4637af3e2781`)，基于刚刚拉取的 `v5.2.4` 旧镜像创建并启动新容器 (`457b687c1ffb`)。 |
| `04:02:06.661` | WUD (`trigger.command.update`) | 容器重建事件引发 WUD 二次触发 `command.update`（此时新容器摘要为 `e4a4f31b0ed5`），被 `wud-success-update.js` 的 30 分钟冷却期拦截（`[skip]`）。 |
| `04:02:06.838` | WUD (`trigger.docker.local`) | 因配置了 `WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true`，WUD 顺手清理了原 `v5.3.1` 镜像（`sha256:72e5677b4795...`），本地仅保留刚拉回的 `v5.2.4` 旧镜像。 |
| `04:02:17.587` | `wud-success-update.js` | 首轮脚本轮询重建后的容器，经 `decideVerdict()` 对比镜像构建时间（`2026-11-27` -> `2026-09-29`）**判定为降级 (`verdict: 'downgrade'`)**，打印 `[abort] 判定降级，跳过剩余重试`，并发送邮件 `容器更新被判定为降级: s6qbittorrentnewer`。但此时替换与旧镜像清理均已完成。 |
| `04:04:18` | `hb-sentinel` | Z4Pro 上的 `hb-agent.sh` 探活 `http://127.0.0.1:18083/` 持续收到 `401`（预期 `200`），触发 `CHECK_FAIL` 告警邮件；随后持续失败累计 1258+ 次，直到手动修复。 |

---

## 三、根因深度剖析

本次事故并非单一组件 Bug，而是 **4 个环节的叠加效应**：

### 1. 直接原因：无版本号 `:latest` 标签 + 镜像源双轨不一致与限流回退
- **双轨源不一致**：WUD 的检测配置使用公共源 `WUD_REGISTRY_HUB_URL=https://docker.1ms.run`，而 Docker Daemon 实际拉取镜像时走 `/etc/docker/daemon.json` 中的 `registry-mirrors` 顺序：
  1. `https://<MIRROR_TOKEN>.d.1ms.run`（专属毫秒镜像）
  2. `https://registry.zenithspace.net`（实测 `/v2/` 与 manifest 端点当前均返回 `404 Not Found`，OpenResty）
  3. `https://registry-1.docker.io`（直连被网络阻断，且 Docker 本身就会在所有 mirror 失败后隐式回退至官方源，显式写入属冗余）
- **限流触发回退**：当第一个加速源在 `04:01:45` 返回 `toomanyrequests` 限流时，Docker Daemon 自动向下一端点回退重试，最终拉取到一份滞后两个月的 `:latest` 陈旧镜像（`2026-09-29` 构建的 `v5.2.4`；无论该陈旧 manifest 来自回退端点此前残存缓存还是上游/边缘节点缓存不一致，根本风险在于浮动标签缺乏防倒退校验）。由于 `S6Q/docker-compose.yml` 中使用浮动标签 `superng6/qbittorrent`（隐式 `:latest`），Docker 无法感知语义版本回退，照单全收并重建容器。

### 2. 机制缺陷：WUD 更新链路「先破坏、后验尸」，无前置校验与回滚
- 在 `<APP_CONFIG_ROOT>/wud.yaml` 中虽然设置了 `WUD_TRIGGER_DOCKER_LOCAL_AUTO=false`，但同时开启了 `WUD_TRIGGER_COMMAND_UPDATE_AUTO=true`，由 `<WUD_STORE>/wud-success-update.js` 主动调用 WUD API `POST /api/containers/:id/triggers/docker/local` 来驱动更新。
- **WUD 内核与外围脚本均缺乏前置防降级门禁（Pre-flight Check）**：旧版 WUD `Docker` 触发器在 `pullImage()` 之后直接停删旧容器并重建，外围脚本也只能事后轮询 `decideVerdict()` 才发现构建时间倒退。
- 此时不仅新容器已经跑在旧版镜像上，且因为 `WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true`，原健康版本的镜像已被清理，导致脚本只能发出一封「判定降级」的告警邮件，**既未能阻止降级，也无法就地回滚**。
- *附带发现的脚本实现瑕疵（按 v0.4.1 源码核实修正）*：`wud-success-update.js`（v0.4.1 全文 785 行）在 **第 672–690 行**的 `if (!updated)` 分支仅区分了 `verdict === 'pending'` 与默认超时文案，直接覆写了第 617 行写入的真实降级原因 `errMsg`；且 **第 733–735 行**在退出循环后无条件拼接了 `（已自动重试 3 次，均失败）`（尽管第 706–708 行已在第 1 次尝试后中止）。这导致 **不仅** 落盘的 `.wud-last-update-s6qbittorrentnewer.json` 中 `reason` 被误记为「更新超时…（已自动重试 3 次，均失败）」，**连发出的降级告警邮件正文中的 `原因:` 行**（第 779 行）也同样被污染（仅邮件主题第 756 行正确显示为「容器更新被判定为降级」）。

### 3. 故障放大器：qBittorrent 跨大版本降级的配置结构不兼容
- 核查 `<DATA_ROOT>/Docker/S6Q/s6q/qBittorrent/config/qBittorrent.conf` 可见配置已升级至 `MigrationVersion=8`：
  - `HostHeaderValidation=false`
  - `ServerDomains=*`
  - `Password_PBKDF2=...`
  这些关键项在 `v5.3.x` 中已全部从 `[Preferences]` 迁移至 **`[WebUI]`** 节。
- 当容器被回退到 `v5.2.4` 后，旧版程序只认 `[Preferences]` 中的旧字段而忽略 `[WebUI]`，结果：
  - `HostHeaderValidation` 恢复默认的开启状态，导致 `hb-agent.sh` 通过宿主机映射端口 `http://127.0.0.1:18083/` 访问（请求头 `Host: 127.0.0.1:18083` 与容器内部监听 `8080` 不匹配）时直接返回 **`401 Unauthorized`**；
  - WebUI 管理员密码读取失效、自动生成临时密码，`AutoBangumi`（`<AUTOBANGUMI_IP>`）轮询登录不断报错并触发 qBittorrent IP 封禁。

### 4. 管理盲区：仅移除 `wud.watch=true` 未能覆盖 `watched_containers` 持久化偏好
- 核查 `/store/wud.sqlite` 的 `watched_containers` 表确认：即使设置了 `WUD_WATCHER_LOCAL_WATCHBYDEFAULT=false`，该表内仍保存有 14 条 `watched=1` 记录（含 `2026-09-21 05:35:24 UTC` 写入的 `s6qbittorrentnewer` 及已删除容器 `xiaomusic`；排除 `s6qbittorrentnewer`、`xiaomusic` 和已停止的 `msedge` 后，对应 WUD API 中可见的 11 个运行中容器）。
- 按 WUD fork 优先级（`wud.watch 容器标签 > watched_containers 表 > WATCHBYDEFAULT`），仅删除 `wud.watch=true` 会回落至表内 `watched=1`，因此必须同时：① 在容器 `labels` 中显式声明 **`wud.watch=false`**；② 在 WUD UI 取消勾选或清理 `watched_containers` 对应记录，才能避免未来误删标签时被数据库残留重新拉回监控。

---

## 四、已执行的修复、加固与验证

### 阶段一：应急恢复（`2026-11-30 01:18`）
1. **拉取并核验目标镜像**：
   - 从 `docker.1ms.run` 拉取 `superng6/qbittorrent:5.3.1_v2.1.3`（Index Digest: `sha256:d578ed4e6afd1a9edc9a04f06caaf166ba0ea0ffd031400ce47268f971af26eb`，AMD64 Digest: `sha256:3a12a10e621aed83c61ce6cbae95a7be94d40edc325a0004b8207a980a463ee0`，构建时间 `2026-11-28T02:51:31Z`），并重新打标为 `superng6/qbittorrent:5.3.1_v2.1.3`。
2. **锁定 Compose 版本并显式退出 WUD 监控**：
   - 备份原配置为 `<DATA_ROOT>/Docker/S6Q/docker-compose.yml.bak-20261130`；
   - 更新 `docker-compose.yml`，将 `image` 固定为 `superng6/qbittorrent:5.3.1_v2.1.3`，并新增 `labels: ["wud.watch=false"]`；
   - 执行 `docker compose up -d` 重建 `s6qbittorrentnewer`（重建同时清空了内存中对 `AutoBangumi` 的 IP 封禁）。
3. **关联服务重启与全链路验证**：
   - `docker exec s6qbittorrentnewer qbittorrent-nox --version` 确认为 **`qBittorrent v5.3.1`**；
   - 宿主机探测 `http://127.0.0.1:18083/` 恢复返回 **`HTTP/1.1 200`**；
   - 重启 `AutoBangumi` 后，qBittorrent 日志确认 `<AUTOBANGUMI_IP>` **`WebAPI 登录成功`**；
   - 触发 WUD 重新扫描 `/api/containers/watch`，确认 `s6qbittorrentnewer` 已从 WUD 监控列表移除；
   - 核验远端 `hb-sentinel` D1 数据库：`z4pro` 节点下全部 15 个检查项（含 `qbittorrent`、`autobangumi`）均为 **`OK` (`fails: 0`)**，并已记录 `CHECK_RECOVER` 恢复事件。

### 阶段二：系统性治理与内核加固（`2026-12-01 01:54` 完成并部署验收）
1. **WUD 内核级防降级前置门禁（`DC1024/wud_zh` commit `f0f6c681`，升级至 `wud_zh-beta1.6`）**：
   - 在 `app/triggers/providers/docker/Docker.ts` 新增 `preventdowngrade` 配置项（默认 `true`，支持通过 `WUD_TRIGGER_DOCKER_<NAME>_PREVENTDOWNGRADE=false` 应急放行）；
   - 在 `performUpdate()` 的 `pullImage()` + `inspectImage(newImage)` **之后**、`cloneContainer()` / `stopContainer()` **之前**执行 `checkImageDowngrade()`（过滤零值/可复现构建时间戳，容忍 `60s` 多架构时钟微差）：一旦判定拉取镜像早于当前运行镜像，立即中断更新（绝不停删旧容器），尽力通过 `restorePreviousImageTag()` 将本地被污染的浮动 tag 指回原健康镜像，并抛出带固定前缀 `[DOWNGRADE_BLOCKED]` 的错误；对自动更新、UI 手动点击与 API 调用全路径生效。
   - 新增 7 组单元测试（`Docker.test.ts` 178/178 通过）。
2. **`ops/wud-success-update.js` 升级至 `0.4.2`（联动与文案修复）**：
   - 新增 `parseTriggerError()` 与 `formatFailureReason()`：识别内核返回的 `[DOWNGRADE_BLOCKED]` 错误，立即终止重试、跳过轮询并发送主题为 `容器更新已拦截(防降级): <name>` 的告警；
   - 修复 v0.4.1 中 `downgrade` 失败原因被覆写为「更新超时」且误拼 `（已自动重试 3 次，均失败）` 的双重缺陷，仅在真正多轮重试且非降级时才拼接重试次数；新增 6 组事故回归单测（`ops` 22/22 通过）。
   - GitHub Actions `CI`（`46476081332`）与镜像构建（`46476081355`）均首轮全绿，GHCR `:latest` 内嵌 `revision=f0f6c681`、`WUD_VERSION=wud_zh-beta1.6`。
3. **Z4Pro 现网止血与一次性合并部署（9.10.1 + `beta1.6` + `ops 0.4.2`）**：
   - **关闭即时清理**：备份 `wud.yaml` 为 `wud.yaml.bak-20261201`，将 `WUD_TRIGGER_DOCKER_LOCAL_PRUNE` 改为 `false`，并显式声明 `WUD_TRIGGER_DOCKER_LOCAL_PREVENTDOWNGRADE=true`；
   - **清理失效镜像源（零中断热重载）**：备份 `/etc/docker/daemon.json` 为 `daemon.json.bak-20261201`，移除失效的 `https://registry.zenithspace.net` 与冗余的 `https://registry-1.docker.io`，仅保留 `https://<MIRROR_TOKEN>.d.1ms.run`，通过 `systemctl reload docker`（`SIGHUP`）热重载生效，`docker info` 已确认生效且全部业务容器零重启；
   - **清理数据库残留**：在线热备 `/store/wud.sqlite` 为 `wud.sqlite.bak-20261201`，清理 `watched_containers` 中 `s6qbittorrentnewer` 与已不存在的 `xiaomusic` 两条残留记录（`14 -> 12`）；
   - **上线验收**：拉取并重建 WUD 容器（`running_rev=f0f6c681`，镜像 `sha256:454b4375…`，digest `sha256:24ef3cc6…`），确认 `/api/app` 返回 `wud_zh-beta1.6`、`/store/.ops-version=0.4.2`、迁移链自动补齐至 `[0,1,2,3,4,5,6,7,8,9005]`、触发器注册配置 `{"preventdowngrade":"true","auto":"false","prune":"false"}`、容器 `healthy` / `restarts=0`、API 可见 11 个监控容器且 `0 updateAvailable`。

---

## 五、后续优化与防复发闭环状态

| 优先级 | 建议事项 | 具体做法 | 状态（截至 `2026-12-01`） |
|---|---|---|---|
| **P0** | **核心/带数据迁移风险的服务禁用 `:latest` 自动更新** | 如 `qBittorrent`、`数据库`、各类下载器及媒体核心服务，建议在 `compose` 中锁定具体版本 tag 并显式加 `wud.watch=false`（且同步清理 `watched_containers`），按需手动评审升级。 | **qBittorrent 已闭环**；其余 9 个 `:latest` 监控容器已受 `beta1.6` 内核防降级门禁保护，后续可按需逐步锁版 |
| **P0** | **关闭 `WUD_TRIGGER_DOCKER_LOCAL_PRUNE=true`** | 设为 `false`，保留上一版本镜像作为回滚锚点（后续可按需低频手动或定时仅清理超 7 天悬空镜像）。 | **已完成**（`wud.yaml` 已生效） |
| **P1** | **清理失效/不一致的 Docker Registry Mirror** | 移除 `/etc/docker/daemon.json` 中返回 404 的 `registry.zenithspace.net` 与冗余 `registry-1.docker.io`，仅保留健康的专属 1ms 镜像源并 `SIGHUP` 热重载。 | **已完成**（`docker info` 已生效，零容器中断） |
| **P2** | **构建前置防降级门禁并修复 `wud-success-update.js` 缺陷** | ① 在 WUD `Docker` 触发器内核层实现 `preventdowngrade=true`（先 `pull + inspect` 比对 `Created`，降级则拒停容器并还原浮动 tag）；② `ops 0.4.2` 识别 `[DOWNGRADE_BLOCKED]` 立即中止重试并修复 `downgrade` 落盘/邮件文案覆写 bug。 | **已完成**（`wud_zh-beta1.6` + `ops 0.4.2` 已上线） |
