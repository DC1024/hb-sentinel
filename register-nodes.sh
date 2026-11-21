#!/bin/sh
# 批量为多个节点在 D1 中注册并生成随机 token
# 用法：./register-nodes.sh <worker-url> [node1 node2 ...]
# 示例：./register-nodes.sh https://hb.example.com linux-main openwrt nas pve
# 依赖：wrangler 已登录；openssl（没有则退回 /dev/urandom）

set -eu
URL=${1:-https://hb.example.com}
if [ $# -ge 1 ]; then shift; fi
NODES=${*:-"server1 router nas pve"}

gen() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

echo "-- 节点注册 SQL（token 只打印一次，请立即填到各机 /etc/hb-agent.conf）"
echo

: > /tmp/hb-nodes.sql
: > /tmp/hb-nodes.tokens
for id in $NODES; do
  tok=$(gen)
  printf "%-14s %s\n" "$id" "$tok" | tee -a /tmp/hb-nodes.tokens
  cat >> /tmp/hb-nodes.sql <<SQL
INSERT INTO nodes (id,label,token,threshold_s,enabled) VALUES ('$id','$id','$tok',180,1)
  ON CONFLICT(id) DO UPDATE SET token=excluded.token;
SQL
done

echo
echo "-- 生成的文件：/tmp/hb-nodes.sql"
echo "-- 执行导入：cd worker && wrangler d1 execute hb-sentinel --remote --file=/tmp/hb-nodes.sql"
echo "-- 上报端点：$URL/hb"
