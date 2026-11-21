#!/bin/sh
# hb-agent.sh · 心跳上报客户端（POSIX sh，适配 Debian/Arch/OpenWrt/BusyBox）
# 用法：hb-agent.sh            → 上报一次（由 cron / systemd timer 每 60s 调用）
#       hb-agent.sh --test     → 本地自检，只打印 JSON 不上报
#
# 配置：/etc/hb-agent.conf
#   SENTINEL_URL=https://hb.example.com/hb
#   NODE_ID=z4pro
#   NODE_TOKEN=<per-node token>
#   CHECKS=trek|http://127.0.0.1:80/|200;beszel|http://127.0.0.1:8091/api/health|200;docker|cmd:docker ps -q|expect_nonempty;disk|disk:/

set -u
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}

CONF=${HB_CONF:-/etc/hb-agent.conf}

# 安全解析 KEY=VALUE，不用 `.` 加载：
# CHECKS 里含 `;`，source 会把分号当命令分隔符直接执行 → 必须按行读取并剥引号
conf_get() {
  [ -r "$CONF" ] || return 1
  awk -F= -v k="$1" '
    /^[[:space:]]*#/ { next }
    {
      key = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      if (key != k) next
      sub(/^[^=]*=/, "", $0)
      sub(/^[[:space:]]+/, "", $0)
      sub(/[[:space:]]+$/, "", $0)
      if ($0 ~ /^".*"$/ || $0 ~ /^\x27.*\x27$/) $0 = substr($0, 2, length($0) - 2)
      print $0
      exit
    }
  ' "$CONF"
}

SENTINEL_URL=${SENTINEL_URL:-$(conf_get SENTINEL_URL)}
NODE_ID=${NODE_ID:-$(conf_get NODE_ID)}
NODE_TOKEN=${NODE_TOKEN:-$(conf_get NODE_TOKEN)}
CHECKS=${CHECKS:-$(conf_get CHECKS)}
TIMEOUT=${TIMEOUT:-$(conf_get TIMEOUT)}
TIMEOUT=${TIMEOUT:-4}
CURL_FLAGS=${CURL_FLAGS:-$(conf_get CURL_FLAGS)}
DOCKER_MON=${DOCKER_MON:-$(conf_get DOCKER_MON)}
DOCKER_MON=${DOCKER_MON:-auto}
DOCKER_IGNORE=${DOCKER_IGNORE:-$(conf_get DOCKER_IGNORE)}

die() { echo "hb-agent: $*" >&2; exit 1; }
[ "${1:-}" = "--test" ] && TEST=1 || TEST=0

log() { logger -t hb-agent "$*" 2>/dev/null || true; }

# ---------- 基础环境 ----------

boot_id() {
  if [ -r /proc/sys/kernel/random/boot_id ]; then
    cut -c1-8 /proc/sys/kernel/random/boot_id
  else
    # OpenWrt / BusyBox 无 boot_id，用开机时间派生，稳定且可区分重启
    awk '{print "u" int($1)}' /proc/uptime
  fi
}

uptime_s() { cut -d. -f1 /proc/uptime 2>/dev/null || echo 0; }

iso_ts() {
  # BusyBox date 不支持 -Iseconds，退回 POSIX 格式
  date -Iseconds 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%S+08:00
}

# ---------- 健康检查引擎 ----------
# 语法：id|target|expect[;id|target|expect...]
#   target = http(s)://...   → HTTP 探测，expect 为状态码
#            cmd:...          → shell 命令，expect 为 expect_zero / expect_nonempty
#            disk:/path       → 磁盘使用率，expect 为百分比上限（默认 90）
#            tcp:host:port    → TCP 连通性，expect 为 open

run_one() {
  _id=$1; _target=$2; _expect=$3

  case "$_target" in
    http://*|https://*)
      # curl 连接失败时仍会打印 -w 的 %{http_code}（000）并返回非零码，
      # 因此不能用 `|| echo 000` 兜底，否则会叠加成 "000000"
      case "$_target" in
        https://127.0.0.1*|https://localhost*) _k="-k" ;;
        *) _k="" ;;
      esac
      _code=$(curl -s $_k -o /dev/null -w '%{http_code}' --max-time "$TIMEOUT" "$_target" 2>/dev/null)
      [ -n "$_code" ] || _code=000
      case ",$_expect," in
        *,"$_code",*) echo "{\"id\":\"$_id\",\"ok\":true,\"code\":\"$_code\"}" ;;
        *)            echo "{\"id\":\"$_id\",\"ok\":false,\"code\":\"$_code\"}" ;;
      esac
      ;;
    cmd:*)
      _cmd=${_target#cmd:}
      if sh -c "$_cmd" >/dev/null 2>&1; then _rc=0; else _rc=$?; fi
      case "$_expect" in
        expect_nonempty)
          _out=$(sh -c "$_cmd" 2>/dev/null | head -1)
          [ -n "$_out" ] && echo "{\"id\":\"$_id\",\"ok\":true}" || echo "{\"id\":\"$_id\",\"ok\":false}"
          ;;
        *)
          [ "$_rc" = "0" ] && echo "{\"id\":\"$_id\",\"ok\":true}" || echo "{\"id\":\"$_id\",\"ok\":false,\"rc\":$_rc}"
          ;;
      esac
      ;;
    disk:*)
      _path=${_target#disk:}
      _pct=$(df -P "$_path" 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')
      _limit=${_expect:-90}
      if [ -n "$_pct" ] && [ "$_pct" -le "$_limit" ]; then
        echo "{\"id\":\"$_id\",\"ok\":true,\"pct\":$_pct}"
      else
        echo "{\"id\":\"$_id\",\"ok\":false,\"pct\":${_pct:-0}}"
      fi
      ;;
    tcp:*)
      _hp=${_target#tcp:}
      _h=${_hp%:*}; _p=${_hp##*:}
      _ok=0
      if nc -h 2>&1 | grep -q -- '-z'; then
        nc -z -w "$TIMEOUT" "$_h" "$_p" 2>/dev/null && _ok=1
      elif command -v bash >/dev/null 2>&1; then
        timeout "$TIMEOUT" bash -c "exec 3<>/dev/tcp/$_h/$_p" 2>/dev/null && _ok=1
      else
        curl -s --connect-only --max-time "$TIMEOUT" "http://$_h:$_p" >/dev/null 2>&1 && _ok=1
      fi
      if [ "$_ok" = 1 ]; then
        echo "{\"id\":\"$_id\",\"ok\":true}"
      else
        echo "{\"id\":\"$_id\",\"ok\":false}"
      fi
      ;;
    *)
      echo "{\"id\":\"$_id\",\"ok\":false,\"code\":\"bad_target\"}"
      ;;
  esac
}

build_checks() {
  _out=''; _first=1
  _rest=$CHECKS
  while [ -n "$_rest" ]; do
    case "$_rest" in
      *";"*) _item=${_rest%%;*}; _rest=${_rest#*;} ;;
      *)     _item=$_rest; _rest='' ;;
    esac
    [ -z "$_item" ] && continue
    _i=$(echo "$_item" | cut -d'|' -f1)
    _t=$(echo "$_item" | cut -d'|' -f2)
    _e=$(echo "$_item" | cut -d'|' -f3)
    _r=$(run_one "$_i" "$_t" "$_e")
    if [ $_first = 1 ]; then _out=$_r; _first=0; else _out="$_out,$_r"; fi
  done
  printf '%s' "$_out"
}

# ---------- Docker 全量容器自动采集 ----------

collect_containers() {
  case "$DOCKER_MON" in
    0|off|false|no) return 1 ;;
  esac
  command -v docker >/dev/null 2>&1 || return 1
  _raw=$(docker ps -a --no-trunc --format '{{.Names}}|{{.State}}|{{.Status}}' 2>/dev/null) || return 1
  printf '%s\n' "$_raw" | awk -F'|' -v ign="$DOCKER_IGNORE" '
    BEGIN {
      n_ign = split(ign, arr, ",")
      for (i = 1; i <= n_ign; i++) {
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", arr[i])
        if (arr[i] != "") igmap[arr[i]] = 1
      }
      first = 1
    }
    function jesc(s) {
      gsub(/\\/, "\\\\", s)
      gsub(/"/, "\\\"", s)
      gsub(/\t/, " ", s)
      gsub(/\r/, "", s)
      return s
    }
    NF >= 2 {
      name = $1; st_key = $2; status = $3
      for (i = 4; i <= NF; i++) status = status "|" $i
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", st_key)
      if (name == "") next
      health = ""
      if (index(status, "(unhealthy)") > 0) health = "unhealthy"
      else if (index(status, "(healthy)") > 0) health = "healthy"
      else if (index(status, "(health: starting)") > 0) health = "starting"
      ig = (name in igmap) ? 1 : 0
      if (!first) printf ","
      first = 0
      printf "{\"n\":\"%s\",\"s\":\"%s\",\"h\":\"%s\",\"st\":\"%s\"%s}",
        jesc(name), jesc(st_key), health, jesc(status), (ig ? ",\"ig\":1" : "")
    }
  '
}

# ---------- 主流程 ----------

build_payload() {
  _seq=$1
  _checks=$(build_checks)
  _up=$(uptime_s)
  _boot=$(boot_id)
  _ts=$(iso_ts)
  _cpart=""
  if _ct=$(collect_containers); then
    _cpart=$(printf ',"containers":[%s]' "$_ct")
  fi
  if [ -n "$_seq" ]; then
    printf '{"node":"%s","seq":%s,"ts":"%s","boot_id":"%s","uptime_s":%s,"checks":[%s]%s}' \
      "$NODE_ID" "$_seq" "$_ts" "$_boot" "$_up" "$_checks" "$_cpart"
  else
    printf '{"node":"%s","ts":"%s","boot_id":"%s","uptime_s":%s,"checks":[%s]%s}' \
      "$NODE_ID" "$_ts" "$_boot" "$_up" "$_checks" "$_cpart"
  fi
}

[ "$TEST" = 1 ] && { build_payload ""; printf '\n'; exit 0; }

[ -z "$NODE_ID" ] || [ -z "$SENTINEL_URL" ] && die "NODE_ID / SENTINEL_URL 未配置"

SEQ=$(date +%s)
BODY=$(build_payload "$SEQ")

# shellcheck disable=SC2086
RESP=$(curl -sS $CURL_FLAGS --max-time 6 --retry 2 --retry-delay 2 \
  -X POST "$SENTINEL_URL?node=$NODE_ID" \
  -H 'Content-Type: application/json' \
  -H "X-Token: $NODE_TOKEN" \
  -d "$BODY" 2>&1)

RC=$?
if [ "$RC" != "0" ]; then
  # 上报失败只写日志，不弹告警——本地告警无用，网络已断
  log "heartbeat failed rc=$RC url=$SENTINEL_URL"
  exit 0
fi

case "$RESP" in
  *'"ok":true'*) : ;;
  *) log "sentinel rejected: $RESP" ;;
esac

exit 0
