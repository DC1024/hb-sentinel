// 本地实时预览服务器：用内存 Mock D1 启动真实 worker/src/index.js
// 运行：node test/preview.mjs
// 访问：http://127.0.0.1:18100   默认预览令牌：demo-admin-token
import http from 'node:http';
import fs from 'node:fs/promises';

const src = await fs.readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
const worker = mod.default;

const now = () => Math.floor(Date.now() / 1000);
const ts = now();

const db = {
  nodes: new Map([
    ['linux-app', { id: 'linux-app', label: 'Ubuntu App',    token: 'demo-tok-ubuntu', threshold_s: 180, enabled: 1 }],
    ['arch-box',  { id: 'arch-box',  label: 'Arch Services', token: 'demo-tok-arch',   threshold_s: 180, enabled: 1 }],
    ['pve-host',  { id: 'pve-host',  label: 'PVE Hypervisor',token: 'demo-tok-pve',    threshold_s: 180, enabled: 1 }],
    ['openwrt',   { id: 'openwrt',   label: 'OpenWrt Router',token: 'demo-tok-router', threshold_s: 180, enabled: 1 }],
    ['nas-main',  { id: 'nas-main',  label: 'NAS Storage',   token: 'demo-tok-nas',    threshold_s: 180, enabled: 1 }],
  ]),
  node_state: new Map([
    ['linux-app', {
      state: 'UP', since: ts - 86400 * 3, last_seen: ts - 18, seq: 4210, boot_id: '7c91a3f2',
      payload: JSON.stringify({
        uptime_s: 432180,
        checks: [{ id: 'web', ok: true, code: '200' }, { id: 'disk', ok: true, code: '42%' }],
        containers: [
          { n: 'nginx-proxy', s: 'running', h: 'healthy', st: 'Up 3 days (healthy)' },
          { n: 'app-api', s: 'running', h: '', st: 'Up 3 days' },
        ],
      }),
      notified: 0, maint_until: 0,
    }],
    ['arch-box', {
      state: 'UP', since: ts - 86400 * 5, last_seen: ts - 29, seq: 7190, boot_id: '19e4b801',
      payload: JSON.stringify({
        uptime_s: 691200,
        checks: [{ id: 'ssh', ok: true, code: 'open' }, { id: 'disk', ok: true, code: '31%' }],
        containers: [
          { n: 'qinglong', s: 'running', h: 'healthy', st: 'Up 5 days (healthy)' },
          { n: 'init-pre-job', s: 'exited', h: '', st: 'Exited (0) 2 weeks ago' },
        ],
      }),
      notified: 0, maint_until: 0,
    }],
    ['pve-host', {
      state: 'MAINT', since: ts - 600, last_seen: ts - 45, seq: 1120, boot_id: '9a02d44c',
      payload: JSON.stringify({
        uptime_s: 1209600,
        checks: [{ id: 'pveproxy', ok: true, code: '200' }, { id: 'vm103', ok: true, code: '0' }],
      }),
      notified: 1, maint_until: ts + 1800,
    }],
    ['openwrt', {
      state: 'UP', since: ts - 86400 * 2, last_seen: ts - 12, seq: 2901, boot_id: 'u172800',
      payload: JSON.stringify({
        uptime_s: 172800,
        checks: [{ id: 'uhttpd', ok: true, code: '200' }, { id: 'dnsmasq', ok: true, code: '0' }],
        containers: [{ n: 'adguardhome', s: 'running', h: '', st: 'Up 2 days' }],
      }),
      notified: 0, maint_until: 0,
    }],
    ['nas-main', {
      state: 'UP', since: ts - 3600, last_seen: ts - 22, seq: 901, boot_id: '5510fe2a',
      payload: JSON.stringify({
        uptime_s: 88200,
        checks: [{ id: 'beszel', ok: true, code: '200' }, { id: 'navidrome', ok: false, code: '000' }],
        containers: [
          { n: 'beszel', s: 'running', h: 'healthy', st: 'Up 1 day (healthy)' },
          { n: 'navidrome', s: 'exited', h: '', st: 'Exited (137) 2 minutes ago' },
          { n: 'one-off-test', s: 'exited', h: '', st: 'Exited (0) 3 days ago' },
        ],
      }),
      notified: 0, maint_until: 0,
    }],
  ]),
  check_state: new Map([
    ['nas-main\u0000navidrome', { state: 'WARN', since: ts - 60, fails: 2 }],
  ]),
  container_state: new Map([
    ['linux-app\u0000nginx-proxy', { baseline: 1, ignored: 0, last_state: 'running', last_health: 'healthy', last_status: 'Up 3 days (healthy)', alert_state: 'OK', since: ts - 86400 * 3, fails: 0, last_seen: ts - 18 }],
    ['linux-app\u0000app-api', { baseline: 1, ignored: 0, last_state: 'running', last_health: '', last_status: 'Up 3 days', alert_state: 'OK', since: ts - 86400 * 3, fails: 0, last_seen: ts - 18 }],
    ['arch-box\u0000qinglong', { baseline: 1, ignored: 0, last_state: 'running', last_health: 'healthy', last_status: 'Up 5 days (healthy)', alert_state: 'OK', since: ts - 86400 * 5, fails: 0, last_seen: ts - 29 }],
    ['arch-box\u0000init-pre-job', { baseline: 0, ignored: 0, last_state: 'exited', last_health: '', last_status: 'Exited (0) 2 weeks ago', alert_state: 'OK', since: ts - 86400 * 5, fails: 0, last_seen: ts - 29 }],
    ['openwrt\u0000adguardhome', { baseline: 1, ignored: 0, last_state: 'running', last_health: '', last_status: 'Up 2 days', alert_state: 'OK', since: ts - 86400 * 2, fails: 0, last_seen: ts - 12 }],
    ['nas-main\u0000beszel', { baseline: 1, ignored: 0, last_state: 'running', last_health: 'healthy', last_status: 'Up 1 day (healthy)', alert_state: 'OK', since: ts - 3600, fails: 0, last_seen: ts - 22 }],
    ['nas-main\u0000navidrome', { baseline: 1, ignored: 0, last_state: 'exited', last_health: '', last_status: 'Exited (137) 2 minutes ago', alert_state: 'FAIL', since: ts - 180, fails: 3, last_seen: ts - 22 }],
    ['nas-main\u0000one-off-test', { baseline: 1, ignored: 1, last_state: 'exited', last_health: '', last_status: 'Exited (0) 3 days ago', alert_state: 'OK', since: ts - 3600, fails: 0, last_seen: ts - 22 }],
  ]),
  // 预置一个关闭态，便于在预览台同时看到开/关两种开关样式
  settings: new Map([
    ['daily_report', { key: 'daily_report', value: '0', updated_at: ts - 3600 }],
  ]),
  events: [
    { id: 1, ts: ts - 43200, node_id: '', kind: 'DAILY', channel: 'email', ok: 1, detail: '' },
    { id: 2, ts: ts - 3600, node_id: 'nas-main', kind: 'RECOVER', channel: 'wecom', ok: 1, detail: '' },
    { id: 3, ts: ts - 180, node_id: 'nas-main', kind: 'CONTAINER_FAIL', channel: 'email', ok: 1, detail: '' },
  ],
};

function stmt(sql) {
  const s = sql.replace(/\s+/g, ' ').trim();
  let args = [];
  const api = {
    bind(...a) { args = a; return api; },
    async first() {
      if (s.startsWith('SELECT id,label,token,threshold_s,enabled FROM nodes') ||
          s.startsWith('SELECT id,threshold_s FROM nodes') ||
          s.startsWith('SELECT id FROM nodes') ||
          s.startsWith('SELECT id,label,threshold_s FROM nodes')) {
        const n = db.nodes.get(args[0]);
        return n ? { ...n } : null;
      }
      if (s.startsWith('SELECT last_seen FROM node_state') || s.startsWith('SELECT * FROM node_state')) {
        const r = db.node_state.get(args[0]);
        return r ? { ...r } : null;
      }
      if (s.startsWith('SELECT state,fails FROM check_state')) {
        const r = db.check_state.get(args[0] + '\u0000' + args[1]);
        return r ? { ...r } : null;
      }
      if (s.startsWith('SELECT baseline,ignored,last_state,last_health,last_status FROM container_state WHERE node_id=? AND name=?')) {
        const r = db.container_state.get(args[0] + '\u0000' + args[1]);
        return r ? { ...r } : null;
      }
      if (s.includes('COUNT(*) AS n FROM events')) {
        const [since, pat] = args;
        const pred = pat === 'none' ? (e) => e.channel === 'none' : (e) => (e.kind || '').includes('DOWN');
        return { n: db.events.filter((e) => e.ts >= since && pred(e)).length };
      }
      return null;
    },
    async all() {
      if (s.includes('FROM nodes n LEFT JOIN node_state s')) {
        const rows = [];
        for (const n of db.nodes.values()) {
          if (!n.enabled) continue;
          const st = db.node_state.get(n.id) || {};
          rows.push({ ...n, ...st });
        }
        return { results: rows };
      }
      if (s.startsWith('SELECT id,label,token,threshold_s,enabled FROM nodes ORDER BY id')) {
        return { results: Array.from(db.nodes.values()).sort((a, b) => a.id.localeCompare(b.id)).map((x) => ({ ...x })) };
      }
      if (s.startsWith('SELECT node_id,state,since,last_seen,seq,boot_id,payload,notified,maint_until FROM node_state')) {
        return { results: Array.from(db.node_state.entries()).map(([node_id, st]) => ({ node_id, ...st })) };
      }
      if (s.startsWith('SELECT node_id,check_id,state,since,fails FROM check_state')) {
        return {
          results: Array.from(db.check_state.entries()).map(([k, v]) => {
            const [node_id, check_id] = k.split('\u0000');
            return { node_id, check_id, ...v };
          }),
        };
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
        return { results: db.events.slice().reverse().slice(0, 60) };
      }
      if (s.startsWith('SELECT key,value FROM settings')) {
        return { results: Array.from(db.settings.values()).map((x) => ({ ...x })) };
      }
      return { results: [] };
    },
    async run() {
      if (s.startsWith('INSERT INTO events')) {
        db.events.push({ id: db.events.length + 1, ts: args[0], node_id: args[1], kind: args[2], channel: args[3], ok: args[4], detail: args[5] || '' });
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
        db.node_state.set(args[0], { state: args[1], since: args[2], last_seen: args[3], seq: args[4], boot_id: args[5], payload: args[6], notified: 0, maint_until: args[8] || 0 });
      } else if (s.startsWith('INSERT INTO check_state')) {
        db.check_state.set(args[0] + '\u0000' + args[1], { state: args[2], since: args[3], fails: args[4] });
      } else if (s.startsWith('UPDATE node_state SET state=?') && s.includes('notified=1 WHERE node_id=?')) {
        const r = db.node_state.get(args[2]); if (r) { r.state = args[0]; r.since = args[1]; r.notified = 1; }
      } else if (s.startsWith('UPDATE node_state SET maint_until=?')) {
        const r = db.node_state.get(args[2]); if (r) { r.maint_until = args[0]; r.state = args[1]; r.notified = s.includes('notified=0') ? 0 : 1; }
      } else if (s.startsWith('UPDATE check_state SET state=?')) {
        const r = db.check_state.get(args[2] + '\u0000' + args[3]);
        if (r) { r.state = args[0]; r.since = args[1]; r.fails = 0; }
      } else if (s.startsWith('UPDATE check_state SET fails=0')) {
        const r = db.check_state.get(args[0] + '\u0000' + args[1]);
        if (r) r.fails = 0;
      } else if (s.startsWith('UPDATE container_state SET baseline=?, ignored=?')) {
        const r = db.container_state.get(args[3] + '\u0000' + args[4]);
        if (r) { r.baseline = args[0]; r.ignored = args[1]; r.alert_state = 'OK'; r.fails = 0; r.since = args[2]; }
      }
      return { changes: 1 };
    },
  };
  return api;
}

// 本地预览期间拦截外发告警请求并模拟成功回执
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('qyapi.weixin.qq.com') || u.includes('mock/wecom')) {
    return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  return { ok: true, status: 200, json: async () => ({ code: 200 }) };
};

const env = {
  DB: {
    prepare: stmt,
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  },
  STATUS_TOKEN: 'demo-admin-token',
  WECOM_WEBHOOK: 'https://mock/wecom',
  TG_BOT_TOKEN: 'demo-tg',
  TG_CHAT_ID: '10001',
  BARK_KEY: '',
};

const port = Number(process.env.PORT || 18100);
const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const url = `http://127.0.0.1:${port}${req.url}`;
    const init = {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyBuf,
    };
    const resp = await worker.fetch(new Request(url, init), env);
    res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
    const ab = await resp.arrayBuffer();
    res.end(Buffer.from(ab));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(String(e && e.stack ? e.stack : e));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`hb-sentinel preview listening on http://127.0.0.1:${port} (token: demo-admin-token)`);
});
