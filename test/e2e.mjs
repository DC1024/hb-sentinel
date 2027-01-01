// 端到端演练：用内存 mock 的 D1 跑通 心跳 → 失联聚合 → 恢复 → 容器基线 全链路
// 运行：node test/e2e.mjs
import fs from 'node:fs/promises';

const src = await fs.readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
const worker = mod.default;

// ---------- 极简 D1 mock ----------
const events = [];
const sent = [];
const db = {
  nodes: new Map(),
  node_state: new Map(),
  check_state: new Map(),
  container_state: new Map(),
  settings: new Map(),
  batchCalls: 0,
};

function stmt(sql) {
  const s = sql.replace(/\s+/g, ' ').trim();
  let args = [];
  const api = {
    bind(...a) { args = a; return api; },
    async first() {
      if (s.startsWith('SELECT id,label,token,threshold_s,enabled FROM nodes')) {
        const n = db.nodes.get(args[0]);
        return n ? { ...n } : null;
      }
      if (s.startsWith('SELECT id,threshold_s FROM nodes WHERE id=?') || s.startsWith('SELECT id FROM nodes WHERE id=?') || s.startsWith('SELECT id,label,threshold_s FROM nodes WHERE id=?')) {
        const n = db.nodes.get(args[0]);
        return n ? { ...n } : null;
      }
      if (s.startsWith('SELECT last_seen FROM node_state WHERE node_id=?') || s.startsWith('SELECT * FROM node_state WHERE node_id=?')) {
        const r = db.node_state.get(args[0]);
        return r ? { ...r } : null;
      }
      if (s.startsWith('SELECT state,fails FROM check_state')) {
        const k = args[0] + '\u0000' + args[1];
        const r = db.check_state.get(k);
        return r ? { ...r } : null;
      }
      if (s.startsWith('SELECT baseline,ignored,last_state,last_health,last_status FROM container_state WHERE node_id=? AND name=?')) {
        const k = args[0] + '\u0000' + args[1];
        const r = db.container_state.get(k);
        return r ? { ...r } : null;
      }
      if (s.includes('COUNT(*) AS n FROM events')) {
        const [since, pat] = args;
        const pred = pat === 'none'
          ? (e) => e.channel === 'none'
          : (e) => (e.kind || '').includes('DOWN');
        return { n: events.filter((e) => e.ts >= since && pred(e)).length };
      }
      return null;
    },
    async all() {
      if (s.includes('FROM nodes n LEFT JOIN node_state s')) {
        const rows = [];
        for (const n of db.nodes.values()) {
          if (!n.enabled) continue;
          const st = db.node_state.get(n.id) || {};
          rows.push({ id: n.id, label: n.label, threshold_s: n.threshold_s,
                      state: st.state, last_seen: st.last_seen, maint_until: st.maint_until,
                      boot_id: st.boot_id, payload: st.payload });
        }
        return { results: rows };
      }
      if (s.startsWith('SELECT id,label,token,threshold_s,enabled FROM nodes ORDER BY id')) {
        return { results: Array.from(db.nodes.values()).sort((a, b) => a.id.localeCompare(b.id)).map((x) => ({ ...x })) };
      }
      if (s.startsWith('SELECT node_id,state,since,last_seen,seq,boot_id,payload,notified,maint_until FROM node_state')) {
        return { results: Array.from(db.node_state.entries()).map(([node_id, st]) => ({ node_id, ...st })) };
      }
      if (s.startsWith('SELECT check_id,state,fails FROM check_state WHERE node_id=?')) {
        const rows = [];
        for (const [k, v] of db.check_state.entries()) {
          const [node_id, check_id] = k.split('\u0000');
          if (node_id === args[0]) rows.push({ check_id, ...v });
        }
        return { results: rows };
      }
      if (s.startsWith('SELECT node_id,check_id,state,since,fails FROM check_state')) {
        return {
          results: Array.from(db.check_state.entries()).map(([k, v]) => {
            const [node_id, check_id] = k.split('\u0000');
            return { node_id, check_id, ...v };
          }),
        };
      }
      if (s.startsWith('SELECT name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen FROM container_state WHERE node_id=?')) {
        const rows = [];
        for (const [k, v] of db.container_state.entries()) {
          const [node_id, name] = k.split('\u0000');
          if (node_id === args[0]) rows.push({ name, ...v });
        }
        return { results: rows };
      }
      if (s.startsWith('SELECT node_id,name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen FROM container_state')) {
        return {
          results: Array.from(db.container_state.entries()).map(([k, v]) => {
            const [node_id, name] = k.split('\u0000');
            return { node_id, name, ...v };
          }),
        };
      }
      if (s.startsWith('SELECT id,ts,node_id,kind,channel,ok,detail FROM events')) {
        return { results: events.slice().reverse().slice(0, 60) };
      }
      if (s.startsWith('SELECT key,value FROM settings')) {
        return { results: Array.from(db.settings.values()).map((x) => ({ ...x })) };
      }
      return { results: [] };
    },
    async run() {
      if (s.startsWith('INSERT INTO events')) {
        events.push({ id: events.length + 1, ts: args[0], node_id: args[1], kind: args[2], channel: args[3], ok: args[4], detail: args[5] || '' });
      } else if (s.startsWith('INSERT INTO settings')) {
        db.settings.set(args[0], { key: args[0], value: args[1], updated_at: args[2] });
      } else if (s.startsWith('INSERT INTO nodes')) {
        db.nodes.set(args[0], { id: args[0], label: args[1], token: args[2], threshold_s: args[3], enabled: args[4] });
      } else if (s.startsWith('UPDATE nodes SET label=?')) {
        const n = db.nodes.get(args[3]);
        if (n) { n.label = args[0]; n.threshold_s = args[1]; n.enabled = args[2]; }
      } else if (s.startsWith('UPDATE nodes SET token=?')) {
        const n = db.nodes.get(args[1]);
        if (n) n.token = args[0];
      } else if (s.startsWith('DELETE FROM container_state WHERE node_id=? AND name=?')) {
        db.container_state.delete(args[0] + '\u0000' + args[1]);
      } else if (s.startsWith('DELETE FROM container_state WHERE node_id=?')) {
        for (const k of Array.from(db.container_state.keys())) {
          if (k.startsWith(args[0] + '\u0000')) db.container_state.delete(k);
        }
      } else if (s.startsWith('DELETE FROM check_state WHERE node_id=?')) {
        for (const k of Array.from(db.check_state.keys())) {
          if (k.startsWith(args[0] + '\u0000')) db.check_state.delete(k);
        }
      } else if (s.startsWith('DELETE FROM node_state WHERE node_id=?')) {
        db.node_state.delete(args[0]);
      } else if (s.startsWith('DELETE FROM nodes WHERE id=?')) {
        db.nodes.delete(args[0]);
      } else if (s.startsWith('INSERT INTO node_state')) {
        db.node_state.set(args[0], { state: args[1], since: args[2], last_seen: args[3],
                                     seq: args[4], boot_id: args[5], payload: args[6], notified: 0, maint_until: args[8] || 0 });
      } else if (s.startsWith('INSERT INTO check_state')) {
        const k = args[0] + '\u0000' + args[1];
        db.check_state.set(k, { state: args[2], since: args[3], fails: args[4] });
      } else if (s.startsWith('UPDATE node_state SET state=?') && s.includes('notified=1 WHERE node_id=?')) {
        const r = db.node_state.get(args[2]); if (r) { r.state = args[0]; r.since = args[1]; r.notified = 1; }
      } else if (s.startsWith('UPDATE node_state SET maint_until=?')) {
        const r = db.node_state.get(args[2]); if (r) { r.maint_until = args[0]; r.state = args[1]; r.notified = s.includes('notified=0') ? 0 : 1; }
      } else if (s.startsWith('UPDATE check_state SET state=?')) {
        const k = args[2] + '\u0000' + args[3]; const r = db.check_state.get(k);
        if (r) { r.state = args[0]; r.since = args[1]; r.fails = 0; }
      } else if (s.startsWith('UPDATE check_state SET fails=0')) {
        const k = args[0] + '\u0000' + args[1]; const r = db.check_state.get(k); if (r) r.fails = 0;
      } else if (s.startsWith('INSERT INTO container_state')) {
        const k = args[0] + '\u0000' + args[1];
        if (args.length === 11) {
          db.container_state.set(k, {
            baseline: args[2], ignored: args[3], last_state: args[4], last_health: args[5],
            last_status: args[6], alert_state: args[7], since: args[8], fails: args[9], last_seen: args[10],
          });
        } else {
          db.container_state.set(k, {
            baseline: args[2], ignored: args[3], last_state: args[4], last_health: args[5],
            last_status: args[6], alert_state: 'OK', since: args[7], fails: 0, last_seen: args[8],
          });
        }
      } else if (s.startsWith('UPDATE container_state SET baseline=?, ignored=?')) {
        const k = args[3] + '\u0000' + args[4]; const r = db.container_state.get(k);
        if (r) { r.baseline = args[0]; r.ignored = args[1]; r.alert_state = 'OK'; r.fails = 0; r.since = args[2]; }
      } else if (s.startsWith('UPDATE container_state SET baseline=?, last_state=?, last_health=?, last_status=?, alert_state=\'OK\'')) {
        const k = args[6] + '\u0000' + args[7]; const r = db.container_state.get(k);
        if (r) {
          r.baseline = args[0]; r.last_state = args[1]; r.last_health = args[2]; r.last_status = args[3];
          r.alert_state = 'OK'; r.since = args[4]; r.fails = 0; r.last_seen = args[5];
        }
      } else if (s.startsWith('UPDATE container_state SET baseline=?, last_state=?, last_health=?, last_status=?, alert_state=?')) {
        const k = args[8] + '\u0000' + args[9]; const r = db.container_state.get(k);
        if (r) {
          r.baseline = args[0]; r.last_state = args[1]; r.last_health = args[2]; r.last_status = args[3];
          r.alert_state = args[4]; r.since = args[5]; r.fails = args[6]; r.last_seen = args[7];
        }
      } else if (s.startsWith('UPDATE container_state SET last_state=?, last_health=?, last_status=?, alert_state=\'OK\'')) {
        const k = args[5] + '\u0000' + args[6]; const r = db.container_state.get(k);
        if (r) {
          r.last_state = args[0]; r.last_health = args[1]; r.last_status = args[2];
          r.alert_state = 'OK'; r.since = args[3]; r.fails = 0; r.last_seen = args[4];
        }
      } else if (s.startsWith('UPDATE container_state SET last_state=\'missing\'')) {
        const k = args[3] + '\u0000' + args[4]; const r = db.container_state.get(k);
        if (r) {
          r.last_state = 'missing'; r.last_health = ''; r.last_status = '容器未出现在 docker ps 中';
          r.alert_state = args[0]; r.since = args[1]; r.fails = args[2];
        }
      }
      return { changes: 1 };
    },
  };
  return api;
}

// ---------- env ----------
const env = {
  DB: {
    prepare: stmt,
    async batch(stmts) {
      db.batchCalls++;
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  },
  STATUS_TOKEN: 'status-token-xyz',
  WECOM_WEBHOOK: 'https://mock/wecom',
  TG_BOT_TOKEN: 'tg', TG_CHAT_ID: '1',
  BARK_KEY: 'bk',
};
globalThis.fetch = async (url, opt) => {
  const body = opt?.body ? JSON.parse(opt.body) : null;
  const text = body?.text?.content || body?.text || (body?.body ? `${body.title}\n${body.body}` : '');
  sent.push({ url: String(url), text });
  return { ok: true, json: async () => (String(url).includes('wecom') ? { errcode: 0 } : { ok: true, code: 200 }) };
};

// ---------- 准备数据 ----------
for (const [id, label] of [['ubuntu','Ubuntu .18'],['arch','Arch .204'],['pve','PVE .50'],['istoreos','iStoreOS .205'],['z4pro','Z4Pro .102']]) {
  db.nodes.set(id, { id, label, token: 'tok-' + id, threshold_s: 180, enabled: 1 });
}

const T = Math.floor(Date.now() / 1000);
const hb = (node, extra = {}) => worker.fetch(new Request(`https://hb.example.com/hb?node=${node}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'X-Token': 'tok-' + node },
  body: JSON.stringify({ node, seq: T, ts: new Date().toISOString(), boot_id: 'aaaa1111',
    uptime_s: 100000, checks: [{ id: 'trek', ok: true, code: '200' }], ...extra }),
}), env);

let passed = 0, failCount = 0;
const pass = (b, m) => {
  if (b) passed++; else failCount++;
  console.log(`${b ? 'PASS' : 'FAIL'}  ${m}`);
};
const clear = () => { sent.length = 0; events.length = 0; };

// ctx.waitUntil 不 await，必须自己收集后等待，否则断言先于扫描完成 → 假失败
const sweep = async (cron = '* * * * *') => {
  const pending = [];
  await worker.scheduled({ cron }, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
};
const sweepResult = async (cron = '* * * * *') => {
  const pending = [];
  await worker.scheduled({ cron }, env, { waitUntil: (p) => pending.push(p) });
  return (await Promise.all(pending))[0];
};

// ---------- 场景 1：首次上报 ----------
clear();
let r = await hb('ubuntu'); let j = await r.json();
pass(j.ok === true && db.node_state.get('ubuntu').state === 'UP', '首次心跳 → 200 且状态 UP');
pass(sent.length === 0, '首次心跳不告警（仅记基线）');

// ---------- 场景 2：鉴权 ----------
r = await worker.fetch(new Request('https://x/hb?node=ubuntu', { method: 'POST',
  headers: { 'content-type': 'application/json', 'X-Token': 'wrong' },
  body: JSON.stringify({ node: 'ubuntu' }) }), env);
pass(r.status === 401, '错误 token → 401');

r = await worker.fetch(new Request('https://x/hb?node=ghost', { method: 'POST',
  headers: { 'content-type': 'application/json', 'X-Token': 'x' },
  body: JSON.stringify({ node: 'ghost' }) }), env);
pass(r.status === 403, '未知节点 → 403');

// ---------- 场景 3：全员静默 → 聚合告警 ----------
clear();
for (const [, n] of db.nodes) await hb(n.id);
sent.length = 0;
// 把全部 last_seen 推到 240s 前，模拟整网断线
for (const st of db.node_state.values()) { st.last_seen = T - 240; st.state = 'UP'; }
await sweep();
pass(sent.length === 1, `全 5 节点静默 → 只发 1 条聚合告警（实际 ${sent.length}）`);
pass(/疑似整网故障/.test(sent[0]?.text || ''), '聚合告警标题含「疑似整网故障」');
pass(/5\/5/.test(sent[0]?.text || ''), '正文标注静默节点数 5/5');

// ---------- 场景 4：重复扫描不刷屏 ----------
sent.length = 0;
await sweep();
await sweep();
pass(sent.length === 0, '已 DOWN 的节点不再重复告警（去重生效）');

// ---------- 场景 5：单节点恢复 ----------
clear();
r = await hb('z4pro', { boot_id: 'bbbb2222', uptime_s: 86 });
j = await r.json();
pass(j.ok === true, '恢复心跳 → 200');
pass(sent.length === 1 && /RECOVER/.test(sent[0].text), '发出 RECOVER 通知');
pass(/疑似断电重启/.test(sent[0].text), 'boot_id 变化 + uptime 小 → 正确判定为断电重启');
pass(/中断时长/.test(sent[0].text), 'RECOVER 正文含中断时长');

// ---------- 场景 6：单节点失联（非整网） ----------
clear();
for (const [, n] of db.nodes) { const st = db.node_state.get(n.id); if (st) { st.last_seen = T; st.state = 'UP'; } }
await hb('arch'); await hb('pve'); await hb('istoreos');
db.node_state.get('z4pro').last_seen = T - 300; db.node_state.get('z4pro').state = 'UP';
db.node_state.get('ubuntu').last_seen = T - 300; db.node_state.get('ubuntu').state = 'UP';
sent.length = 0;
await sweep();
pass(sent.length === 1 && /疑似整网故障/.test(sent[0].text), '2 节点静默仍判为聚合（阈值 ≥2）');

clear();
for (const st of db.node_state.values()) { st.last_seen = T; st.state = 'UP'; }
db.node_state.get('z4pro').last_seen = T - 300; db.node_state.get('z4pro').state = 'UP';
await sweep();
pass(sent.length === 1 && /Z4Pro .102 失联/.test(sent[0].text), '单节点静默 → 单节点告警，标题含主机名');

// ---------- 场景 7：维护窗口 ----------
clear();
for (const st of db.node_state.values()) { st.last_seen = T; st.state = 'UP'; }
let mr = await worker.fetch(new Request('https://x/maint?node=z4pro&minutes=30', {
  method: 'POST', headers: { 'X-Token': 'status-token-xyz' } }), env);
pass(mr.status === 200, '维护窗口设置成功');
db.node_state.get('z4pro').last_seen = T - 600;
await sweep();
pass(sent.length === 0, '维护窗口内失联 → 不告警');

// ---------- 场景 8：服务级检查 ----------
clear();
db.node_state.get('z4pro').last_seen = T;
db.node_state.get('z4pro').state = 'UP';
db.node_state.get('z4pro').maint_until = 0;
for (let i = 1; i <= 3; i++) await hb('z4pro', { checks: [{ id: 'trek', ok: false, code: '502' }] });
pass(sent.length === 1 && /trek 检查失败/.test(sent[0].text), '连续 3 次失败才告警（第 1/2 次静默）');
clear();
await hb('z4pro', { checks: [{ id: 'trek', ok: false }] });
pass(sent.length === 0, '已 FAIL 状态不重复告警');
await hb('z4pro', { checks: [{ id: 'trek', ok: true, code: '200' }] });
pass(sent.length === 1 && /trek 已恢复/.test(sent[0].text), '检查恢复 → 发 RECOVER');

// ---------- 场景 9：通道全挂必须落库 ----------
clear();
const oldFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: false, json: async () => ({ errcode: 1 }) });
await sweep('0 1 * * *');
const failed = events.filter((e) => e.channel === 'none');
pass(failed.length >= 1, `通道全失败落库为 channel=none（${failed.length} 条）——不静默`);
globalThis.fetch = oldFetch;

// ---------- 场景 10：日报 ----------
clear();
await sweep('0 1 * * *');
pass(sent.length === 1 && /DAILY/.test(sent[0].text), '每日 01:00 UTC 发自检日报');
pass(/在线: \d+\/5/.test(sent[0].text), '日报含在线节点数与节点总数');

// ---------- 场景 11：状态页鉴权 ----------
r = await worker.fetch(new Request('https://x/status'), env);
pass(r.status === 401, '状态页无 token → 401');
r = await worker.fetch(new Request('https://x/status?k=' + env.STATUS_TOKEN), env);
const html = await r.text();
pass(r.status === 200 && html.includes('<table'), '状态页带 token → 200 且渲染表格');
pass(html.includes('Z4Pro .102'), '状态页含节点标签');

// ---------- 场景 12：Web 管理控制台页面（无数据泄露） ----------
r = await worker.fetch(new Request('https://x/'), env);
const adminHtml = await r.text();
pass(r.status === 200 && adminHtml.includes('域外心跳哨兵') && !adminHtml.includes('tok-ubuntu'), '控制台首页 200 且不泄露任何节点 Token');

// ---------- 场景 13：控制台 API 鉴权与概览 ----------
r = await worker.fetch(new Request('https://x/api/overview'), env);
pass(r.status === 401, '/api/overview 无令牌 → 401');

const authH = { 'Authorization': 'Bearer ' + env.STATUS_TOKEN, 'content-type': 'application/json' };
r = await worker.fetch(new Request('https://x/api/overview', { headers: authH }), env);
const ov = await r.json();
pass(r.status === 200 && ov.ok && ov.nodes.length === 5 && ov.channels.wecom === true, '/api/overview 返回 5 节点与通道配置状态');
pass(ov.nodes.every((n) => n.token === undefined && typeof n.token_hint === 'string'), '/api/overview 仅返回脱敏 token_hint，不暴露明文 Token');

// ---------- 场景 14：节点新增 / 重复拦截 / 修改 / 轮换 Token / 删除 ----------
r = await worker.fetch(new Request('https://x/api/nodes', {
  method: 'POST', headers: authH, body: JSON.stringify({ id: 'nas2', label: 'NAS 备机', threshold_s: 240 })
}), env);
const created = await r.json();
pass(r.status === 201 && created.ok && /^[0-9a-f]{32}$/.test(created.node.token), 'POST /api/nodes 创建节点并生成 32 位随机 Token');

r = await worker.fetch(new Request('https://x/api/nodes', {
  method: 'POST', headers: authH, body: JSON.stringify({ id: 'nas2', label: 'dup' })
}), env);
pass(r.status === 409, '重复节点 ID → 409');

r = await worker.fetch(new Request('https://x/api/nodes/nas2', {
  method: 'PATCH', headers: authH, body: JSON.stringify({ label: 'NAS 备机改', threshold_s: 300, enabled: false })
}), env);
const patched = await r.json();
pass(r.status === 200 && patched.node.label === 'NAS 备机改' && patched.node.enabled === false, 'PATCH /api/nodes/nas2 修改标签与禁用状态成功');

r = await worker.fetch(new Request('https://x/api/nodes/nas2/rotate-token', { method: 'POST', headers: authH }), env);
const rot = await r.json();
pass(r.status === 200 && /^[0-9a-f]{32}$/.test(rot.token) && rot.token !== created.node.token, 'POST /api/nodes/nas2/rotate-token 轮换生成新 Token');

r = await worker.fetch(new Request('https://x/api/nodes/nas2', { method: 'DELETE', headers: authH }), env);
pass(r.status === 200 && !db.nodes.has('nas2'), 'DELETE /api/nodes/nas2 删除节点及关联状态成功');

// ---------- 场景 15：面板维护窗口开启与取消 ----------
r = await worker.fetch(new Request('https://x/api/nodes/z4pro/maint', {
  method: 'POST', headers: authH, body: JSON.stringify({ minutes: 60 })
}), env);
pass(r.status === 200 && db.node_state.get('z4pro').state === 'MAINT', '面板开启维护窗口 → MAINT');

r = await worker.fetch(new Request('https://x/api/nodes/z4pro/maint', {
  method: 'POST', headers: authH, body: JSON.stringify({ minutes: 0 })
}), env);
pass(r.status === 200 && db.node_state.get('z4pro').maint_until === 0, '面板结束维护窗口 → maint_until 清零');

// ---------- 场景 16：面板测试告警 & 手动巡检 ----------
clear();
r = await worker.fetch(new Request('https://x/api/test-alert', {
  method: 'POST', headers: authH, body: JSON.stringify({ channel: 'chain' })
}), env);
const ta = await r.json();
pass(r.status === 200 && ta.ok === true && ta.channel === 'wecom', 'POST /api/test-alert 按降级链触发并命中企微');

r = await worker.fetch(new Request('https://x/api/sweep', { method: 'POST', headers: authH }), env);
const sw = await r.json();
pass(r.status === 200 && sw.ok === true && sw.total === 5, 'POST /api/sweep 手动巡检返回统计');

// ---------- 场景 17：邮箱 SMTP-TLS 通道（Mock Socket 全握手 + 降级 + 双发） ----------
const smtpLog = [];
function createMockSocket() {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const inbox = [];
  let inData = false;
  let dataBuf = '';
  let closed = false;
  let waiter = null;

  const pushReply = (txt) => {
    inbox.push(enc.encode(txt));
    if (waiter) { const w = waiter; waiter = null; w(); }
  };
  pushReply('220 smtp.qq.com Esmtp QQ Mail Server\r\n');

  return {
    readable: {
      getReader() {
        return {
          async read() {
            while (!inbox.length && !closed) {
              await new Promise((res) => { waiter = res; });
            }
            if (inbox.length) return { value: inbox.shift(), done: false };
            return { value: undefined, done: true };
          },
          releaseLock() {},
        };
      },
    },
    writable: {
      getWriter() {
        return {
          async write(chunk) {
            const str = dec.decode(chunk);
            smtpLog.push(str);
            if (inData) {
              dataBuf += str;
              if (dataBuf.includes('\r\n.\r\n') || dataBuf.endsWith('\r\n.')) {
                inData = false;
                pushReply('250 OK: queued as mock-id\r\n');
              }
              return;
            }
            const up = str.trim().toUpperCase();
            if (up.startsWith('EHLO')) pushReply('250-smtp.qq.com\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 73400320\r\n');
            else if (up === 'AUTH LOGIN') pushReply('334 VXNlcm5hbWU6\r\n');
            else if (up.startsWith('MAIL FROM:')) pushReply('250 OK\r\n');
            else if (up.startsWith('RCPT TO:')) pushReply('250 OK\r\n');
            else if (up === 'DATA') { inData = true; dataBuf = ''; pushReply('354 End data with <CR><LF>.<CR><LF>\r\n'); }
            else if (up === 'QUIT') { pushReply('221 Bye\r\n'); closed = true; }
            else if (/^[A-Za-z0-9+/=]+$/.test(str.trim())) {
              const step = smtpLog.filter((x) => /^[A-Za-z0-9+/=]+\r\n$/.test(x)).length;
              pushReply(step === 1 ? '334 UGFzc3dvcmQ6\r\n' : '235 Authentication successful\r\n');
            }
          },
          releaseLock() {},
        };
      },
    },
    async close() { closed = true; if (waiter) { const w = waiter; waiter = null; w(); } },
  };
}

const mailEnv = {
  ...env,
  SMTP_HOST: 'smtp.qq.com',
  SMTP_PORT: '465',
  SMTP_USER: '10001@qq.com',
  SMTP_PASS: 'auth-code-xyz',
  EMAIL_TO: 'dc@example.com',
  __mockConnect: () => createMockSocket(),
};

r = await worker.fetch(new Request('https://x/api/overview', { headers: authH }), mailEnv);
const ovMail = await r.json();
pass(ovMail.channels.email === true, '/api/overview 正确识别 email 通道已配置');

smtpLog.length = 0;
r = await worker.fetch(new Request('https://x/api/test-alert', {
  method: 'POST', headers: authH, body: JSON.stringify({ channel: 'email' })
}), mailEnv);
const mailRes = await r.json();
const rawMail = smtpLog.join('');
pass(r.status === 200 && mailRes.ok === true && mailRes.channel === 'email', 'POST /api/test-alert 指定 email 通道发送成功');
pass(rawMail.includes('MAIL FROM:<10001@qq.com>') && rawMail.includes('RCPT TO:<dc@example.com>'), 'SMTP 正确执行 MAIL FROM 与 RCPT TO 握手');
pass(rawMail.includes('Subject: =?UTF-8?B?'), '邮件主题使用 UTF-8 Base64 RFC2047 编码');

// 测试前置通道全部失败时自动降级到 email
clear();
smtpLog.length = 0;
const prevFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: false, json: async () => ({ errcode: 1 }) });
r = await worker.fetch(new Request('https://x/api/test-alert', {
  method: 'POST', headers: authH, body: JSON.stringify({ channel: 'chain' })
}), mailEnv);
const fbRes = await r.json();
globalThis.fetch = prevFetch;
pass(fbRes.ok === true && fbRes.channel === 'email', '企微/TG/Bark 全部失败时自动降级命中 email 通道');

// 测试 EMAIL_ALWAYS=1 抄送留底
clear();
smtpLog.length = 0;
await sweep('0 1 * * *');
const mailAlwaysEnv = { ...mailEnv, EMAIL_ALWAYS: '1' };
const pendingCc = [];
await worker.scheduled({ cron: '0 1 * * *' }, mailAlwaysEnv, { waitUntil: (p) => pendingCc.push(p) });
await Promise.all(pendingCc);
pass(events.some((e) => e.kind === 'DAILY' && e.channel === 'wecom') &&
     events.some((e) => e.kind === 'DAILY_CC' && e.channel === 'email' && e.ok === 1),
  'EMAIL_ALWAYS=1 时主通道命中企微并同步抄送邮件留底');

// ---------- 场景 18：Docker 容器全量基线跟踪 + 异常聚合告警 + 忽略 + 缺失 ----------
clear();
db.container_state.clear();
const ctInit = [
  { n: 'web-a', s: 'running', h: 'healthy', st: 'Up 3 days (healthy)' },
  { n: 'worker-b', s: 'running', h: '', st: 'Up 3 days' },
  { n: 'init-pre', s: 'exited', h: '', st: 'Exited (0) 2 weeks ago' },
  { n: 'ign-local', s: 'exited', h: '', st: 'Exited (137) 1 day ago', ig: 1 },
];
await hb('arch', { containers: ctInit });
pass(sent.length === 0 && db.container_state.get('arch\u0000web-a').baseline === 1 &&
     db.container_state.get('arch\u0000init-pre').baseline === 0,
  '容器首次发现：running 自动纳入基线，初始 exited 仅记档不误报');

// 稳态复报：不应触发 batch() 写 container_state
const prevBatches = db.batchCalls;
await hb('arch', { containers: ctInit });
pass(db.batchCalls === prevBatches && sent.length === 0, '容器稳态运行：零 D1 写开销');

// 两个容器同时异常（web-a unhealthy, worker-b exited），前 2 次不报，第 3 次聚合发 1 条告警
const ctFail = [
  { n: 'web-a', s: 'running', h: 'unhealthy', st: 'Up 3 days (unhealthy)' },
  { n: 'worker-b', s: 'exited', h: '', st: 'Exited (137) 10 seconds ago' },
  { n: 'init-pre', s: 'exited', h: '', st: 'Exited (0) 2 weeks ago' },
  { n: 'ign-local', s: 'exited', h: '', st: 'Exited (137) 1 day ago', ig: 1 },
];
await hb('arch', { containers: ctFail });
await hb('arch', { containers: ctFail });
pass(sent.length === 0, '容器连续异常 2 次不误报（容忍短时重建）');

await hb('arch', { containers: ctFail });
pass(sent.length === 1 && sent[0].text.includes('2 个容器异常') &&
     sent[0].text.includes('web-a') && sent[0].text.includes('worker-b') &&
     !sent[0].text.includes('init-pre'),
  '容器连续异常 3 次触发聚合告警且精准点名，非基线 init-pre 不误报');

// Web UI 一键忽略 worker-b；随后恢复 web-a → 仅报 web-a 恢复
clear();
r = await worker.fetch(new Request('https://x/api/nodes/arch/containers/worker-b', {
  method: 'POST', headers: authH, body: JSON.stringify({ action: 'ignore' }),
}), env);
pass(r.status === 200 && db.container_state.get('arch\u0000worker-b').ignored === 1 &&
     db.container_state.get('arch\u0000worker-b').alert_state === 'OK',
  'Web 控制台一键忽略容器并清除告警状态');

await hb('arch', { containers: [
  { n: 'web-a', s: 'running', h: 'healthy', st: 'Up 10 seconds (healthy)' },
  { n: 'worker-b', s: 'exited', h: '', st: 'Exited (137) 1 minute ago' },
  { n: 'init-pre', s: 'running', h: '', st: 'Up 5 seconds' },
]});
pass(sent.length === 1 && sent[0].text.includes('web-a') && sent[0].text.includes('容器恢复') &&
     db.container_state.get('arch\u0000init-pre').baseline === 1,
  '容器恢复触发通知，且原未纳入容器启动后自动升格基线');

// 忽略中的 worker-b 即使连续 3 次 exited 也不再告警
clear();
for (let i = 0; i < 3; i++) {
  await hb('arch', { containers: [
    { n: 'web-a', s: 'running', h: 'healthy', st: 'Up 2 minutes (healthy)' },
    { n: 'worker-b', s: 'exited', h: '', st: 'Exited (137) 5 minutes ago' },
    { n: 'init-pre', s: 'running', h: '', st: 'Up 2 minutes' },
  ]});
}
pass(sent.length === 0, '已忽略容器停机不触发告警');

// 移除 init-pre（从 docker ps 消失 3 次）→ 触发 missing 告警
clear();
for (let i = 0; i < 3; i++) {
  await hb('arch', { containers: [
    { n: 'web-a', s: 'running', h: 'healthy', st: 'Up 5 minutes (healthy)' },
    { n: 'worker-b', s: 'exited', h: '', st: 'Exited (137) 8 minutes ago' },
  ]});
}
pass(sent.length === 1 && sent[0].text.includes('init-pre') && sent[0].text.includes('missing'),
  '基线容器从 docker ps 消失连续 3 次触发 missing 告警');

// 删除残留 missing 记录 + 校验 /api/overview 容器汇总
r = await worker.fetch(new Request('https://x/api/nodes/arch/containers/init-pre', {
  method: 'DELETE', headers: authH,
}), env);
pass(r.status === 200 && !db.container_state.has('arch\u0000init-pre'), 'DELETE 容器记录清理成功');

r = await worker.fetch(new Request('https://x/api/overview', { headers: authH }), env);
const ovCt = await r.json();
const archNode = ovCt.nodes.find((n) => n.id === 'arch');
pass(ovCt.summary.containers_total >= 2 && Array.isArray(archNode.containers) &&
     archNode.containers.some((c) => c.name === 'worker-b' && c.ignored === true),
  '/api/overview 正确汇总容器基线与忽略状态');

// 已忽略容器在宿主机被删除后不告警，且 /api/overview 标记 gone=true 以便控制台直接清理
clear();
await hb('arch', { containers: [{ n: 'web-a', s: 'running', h: 'healthy', st: 'Up 6 minutes (healthy)' }] });
r = await worker.fetch(new Request('https://x/api/overview', { headers: authH }), env);
const ovGone = await r.json();
const wb = ovGone.nodes.find((n) => n.id === 'arch').containers.find((c) => c.name === 'worker-b');
pass(sent.length === 0 && wb && wb.gone === true, '已忽略容器从宿主机删除后不告警且标记 gone=true 支持清理');

// 控制台前端：异常排查弹窗、异常筛选 Tab 与容器仅看异常按钮存在且内嵌 JS 语法无误
const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
let inlineJsOk = false;
if (scriptMatch) {
  try { new Function(scriptMatch[1]); inlineJsOk = true; } catch (e) { console.error('inline js syntax error:', e); }
}
pass(
  adminHtml.includes('id="kpiRedCard"') &&
  adminHtml.includes('data-f="ISSUE"') &&
  adminHtml.includes('openIssueModal') &&
  adminHtml.includes('toggle-issue-ct') &&
  adminHtml.includes('id="dailyReportSw"') &&
  adminHtml.includes('id="autoSweepSw"') &&
  adminHtml.includes('巡检与通知策略') &&
  inlineJsOk,
  '管理控制台含异常排查入口、ISSUE 筛选与巡检策略开关且内嵌 JS 语法合法'
);

// ---------- 场景 18：巡检与通知策略开关 ----------
r = await worker.fetch(new Request('https://x/api/settings', { headers: authH }), env);
const st0 = await r.json();
pass(r.status === 200 && st0.settings.daily_report === 1 && st0.settings.auto_sweep === 1, '默认策略：每日日报与自动巡检均开启（无记录回落）');

r = await worker.fetch(new Request('https://x/api/overview', { headers: authH }), env);
const ovSt = await r.json();
pass(ovSt.settings && ovSt.settings.daily_report === 1 && ovSt.settings.auto_sweep === 1, '/api/overview 携带 settings 供控制台渲染开关');

r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({ daily_report: false }) }), env);
const st1 = await r.json();
pass(r.status === 200 && st1.settings.daily_report === 0 && st1.settings.auto_sweep === 1, 'POST /api/settings 关闭日报且不影响其他项');

clear();
const dr0 = await sweepResult('0 1 * * *');
pass(dr0.skipped === true && !sent.some((x) => /DAILY/.test(x.text)), '日报关闭后 09:00 cron 被跳过且不再发送自检日报');

r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({ auto_sweep: false }) }), env);
pass((await r.json()).settings.auto_sweep === 0, 'POST /api/settings 关闭每分钟自动巡检');
clear();
const as0 = await sweepResult('* * * * *');
pass(as0.skipped === true && sent.length === 0, '自动巡检关闭后分钟 cron 被跳过且不产生告警');
r = await worker.fetch(new Request('https://x/api/sweep', { method: 'POST', headers: authH }), env);
const man = await r.json();
pass(man.ok === true && !man.skipped, '关闭自动巡检后控制台「立即巡检」仍可用');

r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({ daily_report: true }) }), env);
pass((await r.json()).settings.daily_report === 1, 'POST /api/settings 可单独恢复日报');
clear();
const dr1 = await sweepResult('0 1 * * *');
pass(!dr1.skipped && sent.filter((x) => /DAILY/.test(x.text)).length === 1, '自动巡检关闭但日报开启时 09:00 日报仍照常发送');

r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({ daily_report: true, auto_sweep: true }) }), env);
const st2 = await r.json();
pass(st2.settings.daily_report === 1 && st2.settings.auto_sweep === 1, 'POST /api/settings 可一次性恢复多项设置');
clear();
await sweep('* * * * *');
pass(!sent.some((x) => /DAILY/.test(x.text)), '恢复后分钟巡检正常执行且不误发日报');

r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', body: JSON.stringify({ daily_report: false }) }), env);
pass(r.status === 401, '/api/settings 无令牌 → 401');
r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({ daily_report: 'yes' }) }), env);
pass(r.status === 400, '/api/settings 非布尔值 → 400');
r = await worker.fetch(new Request('https://x/api/settings', { method: 'POST', headers: authH, body: JSON.stringify({}) }), env);
pass(r.status === 400, '/api/settings 空更新 → 400');

console.log(`\n断言汇总: ${passed} PASS, ${failCount} FAIL`);
console.log('事件流水抽样:', events.slice(0, 3));
if (failCount > 0) process.exit(1);
