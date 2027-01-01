// hb-sentinel · 方案 A 域外心跳哨兵 + Web 管理控制台
// 运行于 Cloudflare Workers + D1
// 端点：
//   GET  /                            Web 管理控制台（需登录，支持 ADMIN_TOKEN / STATUS_TOKEN）
//   GET  /admin                       同上
//   POST /hb?node=<id>                心跳接收（Header: X-Token）
//   GET  /health                      哨兵自检（公开，供第二观察者）
//   GET  /status?k=<token>            经典轻量只读状态页（兼容旧书签与脚本）
//   POST /maint?node=<id>&minutes=<n> 维护窗口快捷接口
//   /api/*                            控制台 REST API（Header: Authorization: Bearer <token>）
// Cron：* * * * *（每分钟扫描）+ 0 1 * * *（每日 09:00 CST 自检日报）
// 两者是否实际执行由 D1 settings 表控制，可在管理控制台「巡检与通知策略」中即时开关

const VERSION = '1.4.0';

const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });

const now = () => Math.floor(Date.now() / 1000);

const fmt = (ts) => {
  if (!ts) return '-';
  const d = new Date((ts + 8 * 3600) * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
};

const dur = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return (h ? h + 'h' : '') + (h || m ? m + 'm' : '') + r + 's';
};

const eq = (a, b) => {
  a = String(a || '');
  b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const genToken = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

const getAdminToken = (env) => env.ADMIN_TOKEN || env.STATUS_TOKEN || '';

const extractBearer = (request) => {
  const auth = request.headers.get('Authorization') || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return request.headers.get('X-Token') || '';
};

const requireAdmin = (request, env) => {
  const expected = getAdminToken(env);
  if (!expected) return json({ ok: false, error: 'admin token not configured' }, 503);
  const provided = extractBearer(request);
  if (!eq(provided, expected)) return json({ ok: false, error: 'unauthorized' }, 401);
  return null;
};

// ---------- 巡检策略设置（D1 settings 表，控制台可即时开关） ----------

const SETTING_KEYS = ['daily_report', 'auto_sweep'];
const DEFAULT_SETTINGS = { daily_report: 1, auto_sweep: 1 };

// 表尚未迁移 / 查询失败时回落为「全部开启」，保证升级过程不中断既有巡检
async function getSettings(env) {
  const out = { ...DEFAULT_SETTINGS };
  try {
    const res = await env.DB.prepare('SELECT key,value FROM settings').all();
    for (const row of (res.results || [])) {
      if (SETTING_KEYS.includes(row.key)) out[row.key] = String(row.value) === '0' ? 0 : 1;
    }
  } catch (e) { /* keep defaults */ }
  return out;
}

// ---------- 告警通道 ----------

async function sendWecom(env, text) {
  if (!env.WECOM_WEBHOOK) return { ok: false, err: 'not configured' };
  const r = await fetch(env.WECOM_WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
  });
  const j = await r.json().catch(() => ({}));
  const ok = r.ok && j.errcode === 0;
  return { ok, err: ok ? '' : `http ${r.status} errcode=${j.errcode ?? '?'} ${j.errmsg || ''}`.trim() };
}

async function sendTelegram(env, text) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return { ok: false, err: 'not configured' };
  const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, disable_web_page_preview: true }),
  });
  const j = await r.json().catch(() => ({}));
  const ok = r.ok && j.ok === true;
  return { ok, err: ok ? '' : `http ${r.status} ${j.description || ''}`.trim() };
}

async function sendBark(env, title, body) {
  if (!env.BARK_KEY) return { ok: false, err: 'not configured' };
  const base = (env.BARK_SERVER || 'https://api.day.app').replace(/\/+$/, '');
  const r = await fetch(`${base}/${env.BARK_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, body, group: 'hb', level: 'timeSensitive' }),
  });
  const j = await r.json().catch(() => ({}));
  const ok = r.ok && j.code === 200;
  return { ok, err: ok ? '' : `http ${r.status} code=${j.code ?? '?'} ${j.message || ''}`.trim() };
}

const b64Utf8 = (str) => {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
};

const wrap76 = (s) => (s.match(/.{1,76}/g) || ['']).join('\r\n');

const cleanHeaderVal = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();

async function sendEmail(env, title, body) {
  const host = (env.SMTP_HOST || '').trim();
  const user = (env.SMTP_USER || '').trim();
  const pass = env.SMTP_PASS || '';
  if (!host || !user || !pass) return { ok: false, err: 'not configured' };

  const port = Number(env.SMTP_PORT) || 465;
  const fromAddr = (env.EMAIL_FROM || user).trim();
  const toList = (env.EMAIL_TO || user)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (!toList.length) return { ok: false, err: 'no recipient' };

  let connectFn = env.__mockConnect;
  if (!connectFn) {
    const mod = await import('cloudflare:sockets');
    connectFn = mod.connect;
  }

  let socket;
  let timer;
  const run = async () => {
    const useImplicitTls = port === 465 || String(env.SMTP_TLS || '').toLowerCase() === 'on';
    socket = connectFn(
      { hostname: host, port },
      { secureTransport: useImplicitTls ? 'on' : 'starttls' }
    );

    const dec = new TextDecoder();
    const enc = new TextEncoder();
    let reader = socket.readable.getReader();
    let writer = socket.writable.getWriter();
    let buf = '';
    const lines = [];

    const readReply = async () => {
      while (true) {
        while (true) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line) continue;
          lines.push(line);
          if (/^\d{3}(?: |$)/.test(line)) {
            const out = lines.splice(0, lines.length);
            return { code: Number(line.slice(0, 3)), lines: out, text: out.join(' | ') };
          }
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('smtp eof');
        buf += dec.decode(value, { stream: true });
      }
    };

    const cmd = async (line, expectCodes) => {
      if (line !== null) await writer.write(enc.encode(line + '\r\n'));
      const rep = await readReply();
      if (!expectCodes.includes(rep.code)) {
        throw new Error(`smtp ${rep.code}: ${rep.text}`);
      }
      return rep;
    };

    await cmd(null, [220]);
    let ehlo = await cmd('EHLO hb-sentinel.local', [250]);

    if (!useImplicitTls) {
      await cmd('STARTTLS', [220]);
      reader.releaseLock();
      writer.releaseLock();
      socket = socket.startTls();
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
      buf = '';
      lines.length = 0;
      ehlo = await cmd('EHLO hb-sentinel.local', [250]);
    }

    const caps = ehlo.lines.join('\n').toUpperCase();
    if (caps.includes('LOGIN') || !caps.includes('PLAIN')) {
      await cmd('AUTH LOGIN', [334]);
      await cmd(b64Utf8(user), [334]);
      await cmd(b64Utf8(pass), [235]);
    } else {
      await cmd('AUTH PLAIN ' + b64Utf8(`\u0000${user}\u0000${pass}`), [235]);
    }

    await cmd(`MAIL FROM:<${cleanHeaderVal(fromAddr)}>`, [250]);
    for (const rcpt of toList) {
      await cmd(`RCPT TO:<${cleanHeaderVal(rcpt)}>`, [250, 251]);
    }
    await cmd('DATA', [354]);

    const msgId = `<${crypto.randomUUID()}@hb-sentinel>`;
    const mail = [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      `From: =?UTF-8?B?${b64Utf8('域外心跳哨兵')}?= <${cleanHeaderVal(fromAddr)}>`,
      `To: ${toList.map(cleanHeaderVal).join(', ')}`,
      `Subject: =?UTF-8?B?${b64Utf8(cleanHeaderVal(title))}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(b64Utf8(String(body ?? '').replace(/\r?\n/g, '\r\n'))),
      '.',
    ].join('\r\n');

    await cmd(mail, [250]);
    try { await cmd('QUIT', [221, 250]); } catch (e) {}
    return { ok: true, err: '' };
  };

  const timeoutMs = Math.min(20000, Math.max(3000, Number(env.SMTP_TIMEOUT_MS) || 12000));
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`smtp timeout (${timeoutMs}ms)`)), timeoutMs);
  });

  try {
    return await Promise.race([run(), timeoutPromise]);
  } catch (e) {
    return { ok: false, err: (e && e.message ? e.message : 'smtp error').slice(0, 180) };
  } finally {
    if (timer) clearTimeout(timer);
    try { if (socket && typeof socket.close === 'function') await socket.close(); } catch (e) {}
  }
}

// 通道链：企微 → Telegram → Bark → Email，逐个降级；全失败必须落库，不许静默
async function dispatch(env, kind, nodeId, title, body, target = 'chain') {
  const text = `${title}\n${body}`;
  const all = {
    wecom: () => sendWecom(env, text),
    telegram: () => sendTelegram(env, text),
    bark: () => sendBark(env, title, body),
    email: () => sendEmail(env, title, body),
  };
  const order = target === 'chain' ? ['wecom', 'telegram', 'bark', 'email'] : (all[target] ? [target] : []);

  let hit = null;
  const errs = [];
  for (const name of order) {
    try {
      const res = await all[name]();
      if (res && (res === true || res.ok)) {
        hit = name;
        break;
      }
      errs.push(`${name}: ${(res && res.err) || 'failed'}`);
    } catch (e) {
      errs.push(`${name}: ${e && e.message ? e.message : 'exception'}`);
    }
  }

  const detail = hit ? '' : (errs.join('; ') || 'all channels failed').slice(0, 240);
  try {
    await env.DB.prepare(
      'INSERT INTO events (ts,node_id,kind,channel,ok,detail) VALUES (?,?,?,?,?,?)'
    ).bind(now(), nodeId || '', kind, hit || 'none', hit ? 1 : 0, detail).run();
  } catch (e) { /* 记录失败不影响主流程 */ }

  // 可选：设置 EMAIL_ALWAYS=1 时，在企微/TG/Bark 已命中时仍同步抄送一封邮件留底
  if (
    target === 'chain' &&
    kind !== 'TEST' &&
    String(env.EMAIL_ALWAYS || '') === '1' &&
    hit && hit !== 'email' &&
    env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS
  ) {
    try {
      const cc = await sendEmail(env, title, body);
      await env.DB.prepare(
        'INSERT INTO events (ts,node_id,kind,channel,ok,detail) VALUES (?,?,?,?,?,?)'
      ).bind(now(), nodeId || '', `${kind}_CC`, 'email', cc.ok ? 1 : 0, cc.ok ? '' : (cc.err || 'failed').slice(0, 240)).run();
    } catch (e) {}
  }

  return { ok: !!hit, channel: hit || 'none', detail };
}

// ---------- 心跳接收 ----------

async function handleHeartbeat(request, env) {
  const url = new URL(request.url);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  const nodeId = url.searchParams.get('node') || body.node;
  if (!nodeId) return json({ ok: false, error: 'node required' }, 400);

  const node = await env.DB.prepare(
    'SELECT id,label,token,threshold_s,enabled FROM nodes WHERE id=?'
  ).bind(nodeId).first();
  if (!node || !node.enabled) return json({ ok: false, error: 'unknown node' }, 403);
  if (!eq(request.headers.get('X-Token'), node.token)) return json({ ok: false, error: 'bad token' }, 401);

  const ts = now();
  const prev = await env.DB.prepare('SELECT * FROM node_state WHERE node_id=?').bind(nodeId).first();
  const state = prev || { state: 'UNKNOWN', since: ts, last_seen: 0, boot_id: null, maint_until: 0 };

  const bootId = String(body.boot_id || '');
  const recovered = state.state === 'DOWN';
  const downSec = recovered ? ts - (state.since || ts) : 0;
  const bootChanged = recovered && !!state.boot_id && bootId && state.boot_id !== bootId;

  const newSince = state.state === 'UP' ? state.since : ts;

  await env.DB.prepare(
    `INSERT INTO node_state (node_id,state,since,last_seen,seq,boot_id,payload,notified,maint_until)
     VALUES (?,?,?,?,?,?,?,0,0)
     ON CONFLICT(node_id) DO UPDATE SET
       state=excluded.state, since=excluded.since, last_seen=excluded.last_seen,
       seq=excluded.seq, boot_id=excluded.boot_id, payload=excluded.payload, notified=0`
  ).bind(nodeId, 'UP', newSince, ts, Number(body.seq) || ts, bootId, JSON.stringify(body)).run();

  if (recovered) {
    const why = bootChanged
      ? `boot_id 已变化 → 疑似断电重启（uptime ${body.uptime_s || '?'}s）`
      : '网络恢复';
    await dispatch(env, 'RECOVER', nodeId,
      `[RECOVER] ${node.label || nodeId} 已恢复`,
      `中断时长: ${dur(downSec)}\n${why}\n时间: ${fmt(ts)}`);
  }

  // 批量读取子服务状态与容器基线状态（仅 2 次 D1 查询，避免 N+1 往返）
  const [chkRows, ctRows] = await Promise.all([
    env.DB.prepare('SELECT check_id,state,fails FROM check_state WHERE node_id=?').bind(nodeId).all(),
    env.DB.prepare(
      'SELECT name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen FROM container_state WHERE node_id=?'
    ).bind(nodeId).all(),
  ]);

  const chkMap = new Map();
  for (const r of (chkRows.results || [])) chkMap.set(r.check_id, r);

  const ctMap = new Map();
  for (const r of (ctRows.results || [])) ctMap.set(r.name, r);

  const batchStmts = [];
  const checkEvents = [];

  // 服务级检查
  for (const c of (body.checks || [])) {
    const cur = chkMap.get(c.id) || { state: 'OK', fails: 0 };

    if (c.ok) {
      if (cur.state === 'FAIL') {
        batchStmts.push(
          env.DB.prepare('UPDATE check_state SET state=?,since=?,fails=0 WHERE node_id=? AND check_id=?')
            .bind('OK', ts, nodeId, c.id)
        );
        checkEvents.push({
          kind: 'CHECK_RECOVER',
          title: `[RECOVER] ${node.label || nodeId} / ${c.id} 已恢复`,
          body: `恢复时间: ${fmt(ts)}`,
        });
      } else if (cur.fails > 0) {
        batchStmts.push(
          env.DB.prepare('UPDATE check_state SET fails=0 WHERE node_id=? AND check_id=?')
            .bind(nodeId, c.id)
        );
      }
    } else {
      const fails = (cur.fails || 0) + 1;
      const flip = fails >= 3 && cur.state !== 'FAIL';
      batchStmts.push(
        env.DB.prepare(
          `INSERT INTO check_state (node_id,check_id,state,since,fails) VALUES (?,?,?,?,?)
           ON CONFLICT(node_id,check_id) DO UPDATE SET state=excluded.state, since=excluded.since, fails=excluded.fails`
        ).bind(nodeId, c.id, flip ? 'FAIL' : cur.state, ts, fails)
      );
      if (flip) {
        checkEvents.push({
          kind: 'CHECK_FAIL',
          title: `[CHECK] ${node.label || nodeId} / ${c.id} 检查失败`,
          body: `连续失败: ${fails} 次\n响应码: ${c.code || 'n/a'}\n节点心跳正常\n时间: ${fmt(ts)}`,
        });
      }
    }
  }

  // Docker 容器全量基线跟踪（仅当客户端上报了 containers 数组时处理；稳态运行零 D1 写开销）
  const ctNewlyFailed = [];
  const ctNewlyRecovered = [];
  if (Array.isArray(body.containers)) {
    const reported = new Map();
    for (const raw of body.containers) {
      const name = String(raw.n || raw.name || '').trim().slice(0, 128);
      if (!name) continue;
      const cState = String(raw.s || raw.state || '').trim().toLowerCase().slice(0, 32);
      const cHealth = String(raw.h || raw.health || '').trim().toLowerCase().slice(0, 32);
      const cStatus = String(raw.st || raw.status || '').trim().slice(0, 120);
      const agentIg = !!raw.ig;
      reported.set(name, { name, cState, cHealth, cStatus, agentIg });
    }

    for (const r of reported.values()) {
      const cur = ctMap.get(r.name);
      const isOk = r.cState === 'running' && r.cHealth !== 'unhealthy';

      if (!cur) {
        // 首次发现：运行中自动纳入基线；初始即停止/创建的仅记档（baseline=0），不误报
        const baseline = isOk ? 1 : 0;
        const ignored = r.agentIg ? 1 : 0;
        const fails = (baseline === 1 && ignored === 0 && !isOk) ? 1 : 0;
        batchStmts.push(
          env.DB.prepare(
            `INSERT INTO container_state (node_id,name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`
          ).bind(nodeId, r.name, baseline, ignored, r.cState, r.cHealth, r.cStatus, 'OK', ts, fails, ts)
        );
        continue;
      }

      const effIgnored = !!cur.ignored || r.agentIg;
      // 曾未纳入基线的容器一旦启动运行（且未被手动忽略），自动升格为基线监控
      const nextBaseline = (!cur.ignored && cur.baseline === 0 && isOk) ? 1 : cur.baseline;

      if (isOk) {
        if (cur.alert_state === 'FAIL' && !effIgnored) {
          ctNewlyRecovered.push({ name: r.name, state: r.cState, health: r.cHealth, status: r.cStatus });
        }
        const needWrite =
          nextBaseline !== cur.baseline ||
          cur.last_state !== r.cState ||
          cur.last_health !== r.cHealth ||
          cur.alert_state !== 'OK' ||
          (cur.fails || 0) !== 0;
        if (needWrite) {
          const nextSince = (cur.last_state !== r.cState || cur.alert_state !== 'OK') ? ts : (cur.since || ts);
          batchStmts.push(
            env.DB.prepare(
              `UPDATE container_state SET baseline=?, last_state=?, last_health=?, last_status=?, alert_state='OK', since=?, fails=0, last_seen=?
               WHERE node_id=? AND name=?`
            ).bind(nextBaseline, r.cState, r.cHealth, r.cStatus, nextSince, ts, nodeId, r.name)
          );
        }
      } else if (nextBaseline === 1 && !effIgnored) {
        const fails = (cur.fails || 0) + 1;
        const flip = fails >= 3 && cur.alert_state !== 'FAIL';
        const nextAlert = flip ? 'FAIL' : cur.alert_state;
        const nextSince = (cur.last_state !== r.cState || cur.last_health !== r.cHealth || flip) ? ts : (cur.since || ts);
        batchStmts.push(
          env.DB.prepare(
            `UPDATE container_state SET baseline=?, last_state=?, last_health=?, last_status=?, alert_state=?, since=?, fails=?, last_seen=?
             WHERE node_id=? AND name=?`
          ).bind(nextBaseline, r.cState, r.cHealth, r.cStatus, nextAlert, nextSince, fails, ts, nodeId, r.name)
        );
        if (flip) {
          ctNewlyFailed.push({ name: r.name, state: r.cState, health: r.cHealth, status: r.cStatus, fails });
        }
      } else {
        // 未纳入基线或已忽略：仅状态变化时落库，不告警
        const needWrite =
          cur.last_state !== r.cState ||
          cur.last_health !== r.cHealth ||
          cur.alert_state !== 'OK' ||
          (cur.fails || 0) !== 0;
        if (needWrite) {
          batchStmts.push(
            env.DB.prepare(
              `UPDATE container_state SET last_state=?, last_health=?, last_status=?, alert_state='OK', since=?, fails=0, last_seen=?
               WHERE node_id=? AND name=?`
            ).bind(r.cState, r.cHealth, r.cStatus, ts, ts, nodeId, r.name)
          );
        }
      }
    }

    // 检查基线中消失的容器（被意外 rm 或崩溃清理）
    for (const cur of ctMap.values()) {
      if (reported.has(cur.name)) continue;
      if (cur.baseline !== 1 || cur.ignored) continue;
      const fails = (cur.fails || 0) + 1;
      const flip = fails >= 3 && cur.alert_state !== 'FAIL';
      const nextAlert = flip ? 'FAIL' : cur.alert_state;
      const nextSince = (cur.last_state !== 'missing' || flip) ? ts : (cur.since || ts);
      batchStmts.push(
        env.DB.prepare(
          `UPDATE container_state SET last_state='missing', last_health='', last_status='容器未出现在 docker ps 中', alert_state=?, since=?, fails=?
           WHERE node_id=? AND name=?`
        ).bind(nextAlert, nextSince, fails, nodeId, cur.name)
      );
      if (flip) {
        ctNewlyFailed.push({ name: cur.name, state: 'missing', health: '', status: '容器已消失/被移除', fails });
      }
    }
  }

  if (batchStmts.length) {
    await env.DB.batch(batchStmts);
  }

  for (const ev of checkEvents) {
    await dispatch(env, ev.kind, nodeId, ev.title, ev.body);
  }

  const label = node.label || nodeId;
  if (ctNewlyFailed.length) {
    const title = ctNewlyFailed.length === 1
      ? `[CONTAINER] ${label} / ${ctNewlyFailed[0].name} 异常`
      : `[CONTAINER] ${label} ${ctNewlyFailed.length} 个容器异常`;
    const lines = ctNewlyFailed.map((x) =>
      `- ${x.name}: ${x.state}${x.health ? ` (${x.health})` : ''} | ${x.status || '-'}（连续 ${x.fails} 次）`
    );
    await dispatch(env, 'CONTAINER_FAIL', nodeId, title,
      `${lines.join('\n')}\n节点心跳正常\n时间: ${fmt(ts)}`);
  }
  if (ctNewlyRecovered.length) {
    const title = ctNewlyRecovered.length === 1
      ? `[RECOVER] ${label} / ${ctNewlyRecovered[0].name} 容器恢复`
      : `[RECOVER] ${label} ${ctNewlyRecovered.length} 个容器恢复`;
    const lines = ctNewlyRecovered.map((x) =>
      `- ${x.name}: ${x.state}${x.health ? ` (${x.health})` : ''}`
    );
    await dispatch(env, 'CONTAINER_RECOVER', nodeId, title,
      `${lines.join('\n')}\n恢复时间: ${fmt(ts)}`);
  }

  return json({ ok: true, state: 'UP', ts });
}

// ---------- 定时扫描 ----------

async function runSweep(env, cron) {
  const settings = await getSettings(env);
  const isMinuteCron = cron === '* * * * *';
  const isDailyCron = cron === '0 1 * * *';

  // cron 保留在 wrangler.toml 中，实际执行与否由控制台开关决定（无需重新部署）
  if ((isMinuteCron && !settings.auto_sweep) || (isDailyCron && !settings.daily_report)) {
    return { ts: now(), total: 0, alive: 0, newly_down: 0, skipped: true };
  }

  const ts = now();
  const rows = await env.DB.prepare(
    `SELECT n.id, n.label, n.threshold_s, s.state, s.last_seen, s.maint_until
     FROM nodes n LEFT JOIN node_state s ON s.node_id = n.id
     WHERE n.enabled = 1`
  ).all();

  const list = (rows.results || []);
  const alive = list.filter((r) => r.last_seen && ts - r.last_seen <= (r.threshold_s || 180));
  const down = list.filter((r) => {
    if (r.state === 'DOWN') return false;
    if (!r.last_seen) return false;
    if ((r.maint_until || 0) > ts) return false;
    return ts - r.last_seen > (r.threshold_s || 180);
  });

  if (down.length) {
    const whole = down.length >= 2;
    const names = down.map((d) => d.label || d.id).join(', ');
    const oldest = Math.min(...down.map((d) => d.last_seen));
    const online = list.length - down.length;

    const title = whole
      ? `[DOWN] 疑似整网故障（${down.length}/${list.length} 节点静默）`
      : `[DOWN] ${down[0].label || down[0].id} 失联`;

    const body = whole
      ? `静默节点: ${names}\n最后心跳: ${fmt(oldest)}（${dur(ts - oldest)}前）\n仍在线: ${online}/${list.length}\n推断: 出口中断 / 停电 / 主路由故障`
      : `最后心跳: ${fmt(oldest)}（${dur(ts - oldest)}前）\n同期在线: ${online}/${list.length} → 单节点故障`;

    await dispatch(env, whole ? 'DOWN_WHOLE' : 'DOWN', whole ? '' : down[0].id, title, body);

    for (const d of down) {
      await env.DB.prepare(
        'UPDATE node_state SET state=?, since=?, notified=1 WHERE node_id=?'
      ).bind('DOWN', ts, d.id).run();
    }
  }

  if (isDailyCron) {
    const since = ts - 86400;
    const ev = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind LIKE ?'
    ).bind(since, '%DOWN%').first();
    const flaky = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND channel = ?'
    ).bind(since, 'none').first();

    await dispatch(env, 'DAILY', '',
      `[DAILY] 哨兵自检 ${fmt(ts).slice(0, 16)}`,
      `在线: ${alive.length}/${list.length}\n近 24h 失联事件: ${ev ? ev.n : 0}\n通道发送全失败: ${flaky ? flaky.n : 0}\n哨兵版本: ${VERSION}`);
  }

  return { ts, total: list.length, alive: alive.length, newly_down: down.length };
}

// ---------- 经典只读状态页 & 快捷维护接口（保持向后兼容） ----------

async function handleStatus(request, env) {
  const url = new URL(request.url);
  const k = url.searchParams.get('k') || extractBearer(request);
  const expected = getAdminToken(env);
  if (!expected || !eq(k, expected)) return new Response('unauthorized', { status: 401 });

  const ts = now();
  const rows = await env.DB.prepare(
    `SELECT n.id, n.label, n.threshold_s, s.state, s.last_seen, s.boot_id, s.payload, s.maint_until
     FROM nodes n LEFT JOIN node_state s ON s.node_id = n.id WHERE n.enabled = 1 ORDER BY n.id`
  ).all();

  const tr = (rows.results || []).map((r) => {
    const silent = r.last_seen ? ts - r.last_seen : -1;
    const st = (r.maint_until || 0) > ts ? 'MAINT' : (silent < 0 ? 'PENDING' : (silent > (r.threshold_s || 180) ? 'DOWN' : 'UP'));
    let checks = [];
    try { checks = (JSON.parse(r.payload || '{}').checks || []).map((c) => `${esc(c.id)}${c.ok ? '✓' : '✗'}`); } catch (e) {}
    return `<tr><td>${esc(r.label || r.id)}</td><td class="s-${st}">${st}</td><td>${r.last_seen ? fmt(r.last_seen) : '-'}</td><td>${silent < 0 ? '-' : dur(silent) + ' 前'}</td><td>${checks.join(' ') || '-'}</td></tr>`;
  }).join('');

  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>哨兵状态</title>
<style>
body{font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;margin:0;padding:20px;background:#f6f7f9;color:#111827}
h1{font-size:16px;font-weight:500;margin:0 0 12px}
table{border-collapse:collapse;width:100%;background:#fff;border-radius:12px;overflow:hidden;font-size:13px}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #eceef1}
th{background:#fafbfc;font-weight:500;color:#4b5563;font-size:12px}
.s-UP{color:#047857}.s-DOWN{color:#b91c1c;font-weight:500}.s-MAINT{color:#b45309}.s-PENDING{color:#6b7280}
footer{margin-top:12px;font-size:12px;color:#6b7280}
</style>
<h1>域外心跳哨兵 · ${fmt(ts)}</h1>
<table><thead><tr><th>节点</th><th>状态</th><th>最后心跳</th><th>静默时长</th><th>检查项</th></tr></thead><tbody>${tr}</tbody></table>
<footer>v${VERSION} · 刷新即重算 · <a href="/">进入完整管理控制台</a></footer>`;

  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function setMaintenance(env, nodeId, minutes) {
  const node = await env.DB.prepare('SELECT id,threshold_s FROM nodes WHERE id=?').bind(nodeId).first();
  if (!node) return null;

  const ts = now();
  const prev = await env.DB.prepare('SELECT last_seen FROM node_state WHERE node_id=?').bind(nodeId).first();

  if (minutes === 0) {
    const silent = prev && prev.last_seen ? ts - prev.last_seen : -1;
    const nextState = silent < 0 ? 'UNKNOWN' : (silent <= (node.threshold_s || 180) ? 'UP' : 'UNKNOWN');
    if (prev) {
      await env.DB.prepare(
        'UPDATE node_state SET maint_until=?, state=?, notified=0 WHERE node_id=?'
      ).bind(0, nextState, nodeId).run();
    }
    return { ok: true, node: nodeId, until: 0, until_human: '-' };
  }

  const m = Math.min(1440, Math.max(1, Number(minutes) || 30));
  const until = ts + m * 60;
  if (prev) {
    await env.DB.prepare(
      'UPDATE node_state SET maint_until=?, state=?, notified=1 WHERE node_id=?'
    ).bind(until, 'MAINT', nodeId).run();
  } else {
    await env.DB.prepare(
      'INSERT INTO node_state (node_id,state,since,last_seen,seq,boot_id,payload,notified,maint_until) VALUES (?,?,?,?,?,?,?,?,?)'
    ).bind(nodeId, 'MAINT', ts, 0, 0, '', '', 1, until).run();
  }

  return { ok: true, node: nodeId, until, until_human: fmt(until) };
}

async function handleMaint(request, env) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const nodeId = url.searchParams.get('node');
  const rawMin = url.searchParams.get('minutes');
  const minutes = rawMin === '0' ? 0 : Math.min(240, Math.max(1, Number(rawMin) || 30));
  if (!nodeId) return json({ ok: false, error: 'node required' }, 400);

  const res = await setMaintenance(env, nodeId, minutes);
  if (!res) return json({ ok: false, error: 'node not found' }, 404);
  return json(res);
}

// ---------- 管理控制台 REST API (/api/*) ----------

async function apiOverview(env) {
  const ts = now();
  const [nodesRes, statesRes, checksRes, containersRes, eventsRes, settings] = await Promise.all([
    env.DB.prepare('SELECT id,label,token,threshold_s,enabled FROM nodes ORDER BY id').all(),
    env.DB.prepare('SELECT node_id,state,since,last_seen,seq,boot_id,payload,notified,maint_until FROM node_state').all(),
    env.DB.prepare('SELECT node_id,check_id,state,since,fails FROM check_state').all(),
    env.DB.prepare('SELECT node_id,name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen FROM container_state').all(),
    env.DB.prepare('SELECT id,ts,node_id,kind,channel,ok,detail FROM events ORDER BY ts DESC, id DESC LIMIT 60').all(),
    getSettings(env),
  ]);

  const stateMap = new Map();
  for (const s of (statesRes.results || [])) stateMap.set(s.node_id, s);

  const checkMap = new Map();
  for (const c of (checksRes.results || [])) {
    if (!checkMap.has(c.node_id)) checkMap.set(c.node_id, new Map());
    checkMap.get(c.node_id).set(c.check_id, c);
  }

  const ctStateMap = new Map();
  for (const ct of (containersRes.results || [])) {
    if (!ctStateMap.has(ct.node_id)) ctStateMap.set(ct.node_id, new Map());
    ctStateMap.get(ct.node_id).set(ct.name, ct);
  }

  const summary = {
    total: 0, enabled: 0, up: 0, down: 0, maint: 0, pending: 0, disabled: 0, failing_checks: 0,
    containers_total: 0, containers_running: 0, containers_tracked: 0, containers_fail: 0, containers_ignored: 0,
  };

  const nodes = (nodesRes.results || []).map((n) => {
    const s = stateMap.get(n.id) || {};
    const thr = Number(n.threshold_s) || 180;
    const lastSeen = Number(s.last_seen) || 0;
    const maintUntil = Number(s.maint_until) || 0;
    const silentS = lastSeen ? Math.max(0, ts - lastSeen) : -1;

    let status = 'PENDING';
    if (!n.enabled) status = 'DISABLED';
    else if (maintUntil > ts) status = 'MAINT';
    else if (!lastSeen) status = 'PENDING';
    else if (silentS > thr) status = 'DOWN';
    else status = 'UP';

    summary.total++;
    if (n.enabled) summary.enabled++;
    if (status === 'UP') summary.up++;
    else if (status === 'DOWN') summary.down++;
    else if (status === 'MAINT') summary.maint++;
    else if (status === 'PENDING') summary.pending++;
    else if (status === 'DISABLED') summary.disabled++;

    let payloadObj = {};
    try { payloadObj = JSON.parse(s.payload || '{}'); } catch (e) {}
    const csNode = checkMap.get(n.id);
    const checks = (Array.isArray(payloadObj.checks) ? payloadObj.checks : []).map((c) => {
      const dbC = csNode ? csNode.get(c.id) : null;
      const fails = dbC ? Number(dbC.fails) || 0 : (c.ok ? 0 : 1);
      const state = dbC ? dbC.state : (c.ok ? 'OK' : 'WARN');
      if (state === 'FAIL') summary.failing_checks++;
      return {
        id: String(c.id || ''),
        ok: !!c.ok,
        code: c.code ?? '',
        fails,
        state,
      };
    });

    // 合并最新心跳容器列表与 D1 基线/忽略状态
    const dbCtMap = ctStateMap.get(n.id) || new Map();
    const liveCtMap = new Map();
    if (Array.isArray(payloadObj.containers)) {
      for (const raw of payloadObj.containers) {
        const name = String(raw.n || raw.name || '').trim();
        if (name) liveCtMap.set(name, raw);
      }
    }
    const allNames = new Set([...dbCtMap.keys(), ...liveCtMap.keys()]);
    const hasLiveContainers = Array.isArray(payloadObj.containers);
    const containers = [];
    for (const name of allNames) {
      const dbCt = dbCtMap.get(name);
      const liveCt = liveCtMap.get(name);
      const gone = hasLiveContainers && !liveCt;
      const cState = liveCt ? String(liveCt.s || liveCt.state || '') : (dbCt ? dbCt.last_state : 'missing');
      const cHealth = liveCt ? String(liveCt.h || liveCt.health || '') : (dbCt ? dbCt.last_health : '');
      const cStatus = liveCt ? String(liveCt.st || liveCt.status || '') : (dbCt ? dbCt.last_status : '');
      const agentIgnored = !!(liveCt && liveCt.ig);
      const dbIgnored = dbCt ? !!dbCt.ignored : false;
      const ignored = dbIgnored || agentIgnored;
      const baseline = dbCt ? !!dbCt.baseline : (cState === 'running' && cHealth !== 'unhealthy');
      const fails = dbCt ? (Number(dbCt.fails) || 0) : 0;
      const alertState = dbCt ? (dbCt.alert_state || 'OK') : 'OK';
      const isRunning = cState === 'running' && cHealth !== 'unhealthy';

      summary.containers_total++;
      if (isRunning) summary.containers_running++;
      if (baseline && !ignored) summary.containers_tracked++;
      if (ignored) summary.containers_ignored++;
      if (alertState === 'FAIL' && !ignored) summary.containers_fail++;

      containers.push({
        name,
        state: cState,
        health: cHealth,
        status: cStatus,
        baseline,
        ignored,
        db_ignored: dbIgnored,
        agent_ignored: agentIgnored,
        gone,
        alert_state: alertState,
        fails,
        since: dbCt ? (Number(dbCt.since) || 0) : 0,
      });
    }
    containers.sort((a, b) => {
      const rank = (x) => {
        if (x.alert_state === 'FAIL' && !x.ignored) return 0;
        if (x.baseline && !x.ignored && x.fails > 0) return 1;
        if (x.baseline && !x.ignored) return 2;
        if (x.ignored) return 3;
        return 4;
      };
      const dr = rank(a) - rank(b);
      return dr !== 0 ? dr : a.name.localeCompare(b.name);
    });

    const tok = String(n.token || '');
    return {
      id: n.id,
      label: n.label || n.id,
      threshold_s: thr,
      enabled: !!n.enabled,
      token_hint: tok.length >= 6 ? `${tok.slice(0, 4)}...${tok.slice(-4)}` : '****',
      status,
      since: Number(s.since) || 0,
      last_seen: lastSeen,
      last_seen_human: fmt(lastSeen),
      silent_s: silentS,
      maint_until: maintUntil,
      maint_remaining_s: maintUntil > ts ? maintUntil - ts : 0,
      maint_until_human: maintUntil > ts ? fmt(maintUntil) : '',
      boot_id: s.boot_id || '',
      uptime_s: Number(payloadObj.uptime_s) || 0,
      seq: Number(s.seq) || 0,
      checks,
      containers,
    };
  });

  const events = (eventsRes.results || []).map((e) => ({
    ...e,
    ts_human: fmt(e.ts),
  }));

  return json({
    ok: true,
    ts,
    ts_human: fmt(ts),
    version: VERSION,
    summary,
    settings,
    channels: {
      wecom: !!env.WECOM_WEBHOOK,
      telegram: !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID),
      bark: !!env.BARK_KEY,
      email: !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS),
    },
    nodes,
    events,
  });
}

async function apiCreateNode(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  const id = String(body.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
    return json({ ok: false, error: '节点 ID 仅允许小写字母、数字、-_，长度 1~32' }, 400);
  }

  const existing = await env.DB.prepare('SELECT id FROM nodes WHERE id=?').bind(id).first();
  if (existing) return json({ ok: false, error: `节点 "${id}" 已存在` }, 409);

  const label = String(body.label || id).trim().slice(0, 64) || id;
  const thresholdS = Math.min(3600, Math.max(60, Number(body.threshold_s) || 180));
  const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;
  const token = genToken();

  await env.DB.prepare(
    'INSERT INTO nodes (id,label,token,threshold_s,enabled) VALUES (?,?,?,?,?)'
  ).bind(id, label, token, thresholdS, enabled).run();

  return json({
    ok: true,
    node: { id, label, threshold_s: thresholdS, enabled: !!enabled, token },
  }, 201);
}

async function apiUpdateNode(request, env, nodeId) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  const cur = await env.DB.prepare(
    'SELECT id,label,token,threshold_s,enabled FROM nodes WHERE id=?'
  ).bind(nodeId).first();
  if (!cur) return json({ ok: false, error: 'node not found' }, 404);

  const label = body.label !== undefined ? (String(body.label).trim().slice(0, 64) || nodeId) : cur.label;
  const thresholdS = body.threshold_s !== undefined
    ? Math.min(3600, Math.max(60, Number(body.threshold_s) || 180))
    : cur.threshold_s;
  const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : cur.enabled;

  await env.DB.prepare(
    'UPDATE nodes SET label=?, threshold_s=?, enabled=? WHERE id=?'
  ).bind(label, thresholdS, enabled, nodeId).run();

  return json({ ok: true, node: { id: nodeId, label, threshold_s: thresholdS, enabled: !!enabled } });
}

async function apiRotateToken(env, nodeId) {
  const cur = await env.DB.prepare('SELECT id,label,threshold_s FROM nodes WHERE id=?').bind(nodeId).first();
  if (!cur) return json({ ok: false, error: 'node not found' }, 404);

  const token = genToken();
  await env.DB.prepare('UPDATE nodes SET token=? WHERE id=?').bind(token, nodeId).run();
  return json({ ok: true, id: nodeId, label: cur.label, token });
}

async function apiDeleteNode(env, nodeId) {
  const cur = await env.DB.prepare('SELECT id FROM nodes WHERE id=?').bind(nodeId).first();
  if (!cur) return json({ ok: false, error: 'node not found' }, 404);

  await env.DB.prepare('DELETE FROM container_state WHERE node_id=?').bind(nodeId).run();
  await env.DB.prepare('DELETE FROM check_state WHERE node_id=?').bind(nodeId).run();
  await env.DB.prepare('DELETE FROM node_state WHERE node_id=?').bind(nodeId).run();
  await env.DB.prepare('DELETE FROM nodes WHERE id=?').bind(nodeId).run();
  return json({ ok: true, id: nodeId });
}

async function apiContainerAction(request, env, nodeId, name) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const action = String(body.action || '').trim();
  if (!['ignore', 'unignore', 'watch', 'unwatch'].includes(action)) {
    return json({ ok: false, error: 'invalid action' }, 400);
  }
  const node = await env.DB.prepare('SELECT id FROM nodes WHERE id=?').bind(nodeId).first();
  if (!node) return json({ ok: false, error: 'node not found' }, 404);

  const cur = await env.DB.prepare(
    'SELECT baseline,ignored,last_state,last_health,last_status FROM container_state WHERE node_id=? AND name=?'
  ).bind(nodeId, name).first();

  const ts = now();
  let baseline = cur ? cur.baseline : 1;
  let ignored = cur ? cur.ignored : 0;
  if (action === 'ignore') { ignored = 1; }
  else if (action === 'unignore') { ignored = 0; baseline = 1; }
  else if (action === 'watch') { baseline = 1; ignored = 0; }
  else if (action === 'unwatch') { baseline = 0; ignored = 0; }

  if (cur) {
    await env.DB.prepare(
      `UPDATE container_state SET baseline=?, ignored=?, alert_state='OK', fails=0, since=? WHERE node_id=? AND name=?`
    ).bind(baseline, ignored, ts, nodeId, name).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO container_state (node_id,name,baseline,ignored,last_state,last_health,last_status,alert_state,since,fails,last_seen)
       VALUES (?,?,?,?,?,?,?,'OK',?,0,?)`
    ).bind(nodeId, name, baseline, ignored, '', '', '', ts, ts).run();
  }
  return json({ ok: true, node_id: nodeId, name, baseline: !!baseline, ignored: !!ignored });
}

async function apiDeleteContainer(env, nodeId, name) {
  await env.DB.prepare('DELETE FROM container_state WHERE node_id=? AND name=?').bind(nodeId, name).run();
  return json({ ok: true, node_id: nodeId, name });
}

async function apiNodeMaint(request, env, nodeId) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const minutes = body.minutes === 0 ? 0 : Math.min(1440, Math.max(1, Number(body.minutes) || 30));
  const res = await setMaintenance(env, nodeId, minutes);
  if (!res) return json({ ok: false, error: 'node not found' }, 404);
  return json(res);
}

async function apiTestAlert(request, env) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const channel = ['chain', 'wecom', 'telegram', 'bark', 'email'].includes(body.channel) ? body.channel : 'chain';
  const ts = now();
  const res = await dispatch(
    env,
    'TEST',
    '',
    `[TEST] 哨兵通道测试 (${channel})`,
    `触发来源: Web 管理控制台\n时间: ${fmt(ts)}\n哨兵版本: ${VERSION}`,
    channel
  );
  return json({ ok: res.ok, channel: res.channel, requested: channel, detail: res.detail, ts });
}

async function apiUpdateSettings(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  const patch = {};
  for (const key of SETTING_KEYS) {
    if (body[key] === undefined) continue;
    const v = body[key];
    if (typeof v !== 'boolean' && v !== 0 && v !== 1 && v !== '0' && v !== '1') {
      return json({ ok: false, error: `${key} 必须是布尔值` }, 400);
    }
    patch[key] = (v === false || v === 0 || v === '0') ? '0' : '1';
  }
  if (!Object.keys(patch).length) return json({ ok: false, error: '没有可更新的设置项' }, 400);

  const ts = now();
  await env.DB.batch(Object.entries(patch).map(([key, value]) =>
    env.DB.prepare(
      'INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
    ).bind(key, value, ts)
  ));

  return json({ ok: true, settings: await getSettings(env) });
}

// ---------- Web 管理控制台页面（单文件零外链 · 蓝白科技风） ----------

function renderAdminHtml() {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>域外心跳哨兵 · 管理控制台</title>
<style>
  :root{
    --bg:#f3f6fb;
    --surface:#ffffff;
    --surface-2:#f8fafd;
    --border:#e2e8f0;
    --border-strong:#cbd5e1;
    --text:#0f172a;
    --text-2:#475569;
    --text-3:#64748b;
    --blue:#2563eb;
    --blue-2:#1d4ed8;
    --blue-soft:#eff6ff;
    --green:#059669;
    --green-soft:#ecfdf5;
    --red:#dc2626;
    --red-soft:#fef2f2;
    --amber:#d97706;
    --amber-soft:#fffbeb;
    --slate:#64748b;
    --slate-soft:#f1f5f9;
    --shadow:0 1px 2px rgba(15,23,42,.04),0 4px 16px rgba(37,99,235,.05);
    --radius:14px;
    --mono:ui-monospace,'Cascadia Code','JetBrains Mono',Consolas,monospace;
  }
  *{box-sizing:border-box}
  body{
    margin:0;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;
    background:
      radial-gradient(1200px 420px at 15% -10%,rgba(37,99,235,.08),transparent 60%),
      radial-gradient(900px 360px at 90% -10%,rgba(14,165,233,.08),transparent 55%),
      var(--bg);
    color:var(--text);
    line-height:1.5;
    -webkit-font-smoothing:antialiased;
  }
  .hidden{display:none!important}
  button,input,select{font:inherit}
  .btn{
    display:inline-flex;align-items:center;justify-content:center;gap:6px;
    padding:7px 13px;border-radius:9px;border:1px solid var(--border);
    background:var(--surface);color:var(--text);font-size:13px;font-weight:500;
    cursor:pointer;transition:all .15s ease;white-space:nowrap;
  }
  .btn:hover{border-color:var(--border-strong);background:var(--surface-2)}
  .btn:disabled{opacity:.5;cursor:not-allowed}
  .btn-primary{background:var(--blue);border-color:var(--blue);color:#fff}
  .btn-primary:hover{background:var(--blue-2);border-color:var(--blue-2)}
  .btn-danger{color:var(--red);border-color:#fecaca;background:#fff}
  .btn-danger:hover{background:var(--red-soft);border-color:#fca5a5}
  .btn-sm{padding:5px 10px;font-size:12px;border-radius:7px}
  .btn-ghost{border-color:transparent;background:transparent;color:var(--text-2)}
  .btn-ghost:hover{background:var(--slate-soft);color:var(--text)}

  /* 登录页 */
  .login-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .login-card{
    width:100%;max-width:400px;background:var(--surface);border:1px solid var(--border);
    border-radius:18px;padding:28px;box-shadow:var(--shadow);
  }
  .brand-row{display:flex;align-items:center;gap:10px;margin-bottom:6px}
  .logo-box{
    width:36px;height:36px;border-radius:10px;display:grid;place-items:center;
    background:linear-gradient(135deg,#2563eb,#0ea5e9);color:#fff;flex-shrink:0;
  }
  .login-title{font-size:18px;font-weight:600;margin:0}
  .login-sub{font-size:13px;color:var(--text-3);margin:0 0 20px}
  .field{margin-bottom:14px}
  .field label{display:block;font-size:12px;font-weight:500;color:var(--text-2);margin-bottom:6px}
  .input{
    width:100%;padding:9px 12px;border:1px solid var(--border);border-radius:9px;
    background:#fff;color:var(--text);font-size:13px;outline:none;transition:border-color .15s;
  }
  .input:focus{border-color:var(--blue);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
  .check-row{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-2);margin-bottom:16px}
  .err-box{padding:9px 12px;border-radius:9px;background:var(--red-soft);color:var(--red);font-size:12px;margin-bottom:14px}

  /* 顶部导航 */
  .topbar{
    position:sticky;top:0;z-index:20;
    background:rgba(255,255,255,.88);backdrop-filter:blur(10px);
    border-bottom:1px solid var(--border);
  }
  .topbar-inner{
    max-width:1240px;margin:0 auto;padding:12px 20px;
    display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  }
  .brand{display:flex;align-items:center;gap:10px}
  .brand h1{font-size:16px;font-weight:600;margin:0;letter-spacing:-.01em}
  .ver-pill{
    font-family:var(--mono);font-size:11px;padding:2px 7px;border-radius:999px;
    background:var(--blue-soft);color:var(--blue);border:1px solid #dbeafe;
  }
  .top-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .clock{font-family:var(--mono);font-size:12px;color:var(--text-3);padding:0 6px}

  .container{max-width:1240px;margin:0 auto;padding:20px}

  /* KPI 条 */
  .kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:18px}
  .kpi{
    background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
    padding:14px 16px;box-shadow:var(--shadow);position:relative;overflow:hidden;
    transition:transform .12s ease,border-color .15s ease,box-shadow .15s ease;
  }
  .kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--blue)}
  .kpi.kpi-green::before{background:var(--green)}
  .kpi.kpi-red::before{background:var(--red)}
  .kpi.kpi-amber::before{background:var(--amber)}
  .kpi.kpi-clickable{cursor:pointer}
  .kpi.kpi-clickable:hover{transform:translateY(-1px);border-color:#cbd5e1;box-shadow:0 4px 12px rgba(15,23,42,.08)}
  .kpi.kpi-red.kpi-has-issue{border-color:#fecaca;background:linear-gradient(180deg,#fff5f5,#fff)}
  .kpi.kpi-red.kpi-has-issue:hover{border-color:#f87171}
  .kpi-label{font-size:12px;color:var(--text-3);margin-bottom:4px;display:flex;align-items:center;justify-content:space-between;gap:6px}
  .kpi-hint{font-size:11px;color:var(--text-3);font-weight:500}
  .kpi.kpi-has-issue .kpi-hint{color:var(--red);font-weight:600}
  .kpi-val{font-size:24px;font-weight:700;font-family:var(--mono);letter-spacing:-.02em}
  .kpi-sub{font-size:12px;color:var(--text-2);margin-top:4px;display:flex;gap:8px;flex-wrap:wrap}

  /* 面板卡片 */
  .panel{
    background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
    box-shadow:var(--shadow);margin-bottom:18px;
  }
  .panel-hd{
    padding:13px 16px;border-bottom:1px solid var(--border);
    display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
  }
  .panel-title{font-size:14px;font-weight:600;margin:0;display:flex;align-items:center;gap:8px}
  .panel-bd{padding:16px}

  .chan-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
  .chan-list{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .chan-chip{
    display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:8px;
    font-size:12px;border:1px solid var(--border);background:var(--surface-2);
  }
  .dot{width:7px;height:7px;border-radius:50%;display:inline-block}
  .dot-on{background:var(--green);box-shadow:0 0 0 3px rgba(5,150,105,.15)}
  .dot-off{background:#cbd5e1}

  /* 巡检与通知策略开关 */
  .policy-list{display:flex;flex-direction:column}
  .policy-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:13px 2px;border-bottom:1px solid var(--border)}
  .policy-row:first-child{padding-top:2px}
  .policy-row:last-child{border-bottom:none;padding-bottom:2px}
  .policy-info{min-width:0}
  .policy-name{font-size:13px;font-weight:600;color:var(--text);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .policy-state{font-size:11px;font-weight:500;padding:2px 8px;border-radius:999px;background:var(--green-soft);color:var(--green);border:1px solid #a7f3d0}
  .policy-state.off{background:var(--slate-soft);color:var(--text-3);border-color:var(--border)}
  .policy-desc{font-size:12px;color:var(--text-3);margin-top:4px;line-height:1.55}
  .switch{
    position:relative;flex-shrink:0;width:44px;height:24px;padding:0;border-radius:999px;
    border:1px solid var(--blue);background:var(--blue);cursor:pointer;transition:background .18s ease,border-color .18s ease;
  }
  .switch:hover{background:var(--blue-2);border-color:var(--blue-2)}
  .switch-knob{
    position:absolute;top:2px;left:20px;width:18px;height:18px;border-radius:50%;
    background:#fff;box-shadow:0 1px 3px rgba(15,23,42,.25);transition:left .18s ease;
  }
  .switch[aria-checked="false"]{background:var(--border-strong);border-color:var(--border-strong)}
  .switch[aria-checked="false"]:hover{background:var(--slate);border-color:var(--slate)}
  .switch[aria-checked="false"] .switch-knob{left:2px}
  .switch:disabled{opacity:.55;cursor:wait}

  .toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:14px}
  .tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .tab{
    padding:5px 11px;border-radius:8px;font-size:12px;font-weight:500;
    border:1px solid transparent;background:transparent;color:var(--text-2);cursor:pointer;
  }
  .tab:hover{background:var(--slate-soft)}
  .tab.active{background:var(--blue-soft);color:var(--blue);border-color:#bfdbfe}
  .tab.tab-issue-hot{color:var(--red);border-color:#fecaca;background:var(--red-soft);font-weight:600}
  .tab.tab-issue-hot.active{background:var(--red);color:#fff;border-color:var(--red)}

  /* 节点卡片网格 */
  .node-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(350px,1fr));gap:14px}
  .node-card{
    background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
    padding:16px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:12px;
    transition:border-color .15s ease,box-shadow .2s ease;
  }
  .node-card:hover{border-color:#bfdbfe}
  .node-card.is-down{border-color:#fecaca;background:linear-gradient(180deg,#fffafa,#fff)}
  .node-card.is-disabled{opacity:.7}
  .node-card.node-highlight{border-color:var(--red);box-shadow:0 0 0 3px rgba(220,38,38,.18)}
  .node-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
  .node-name{font-size:15px;font-weight:600;margin:0}
  .node-id{font-family:var(--mono);font-size:11px;color:var(--text-3)}

  .badge{
    display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;
    font-size:11px;font-weight:600;font-family:var(--mono);
  }
  .b-UP{background:var(--green-soft);color:var(--green)}
  .b-DOWN{background:var(--red-soft);color:var(--red)}
  .b-MAINT{background:var(--amber-soft);color:var(--amber)}
  .b-PENDING,.b-DISABLED{background:var(--slate-soft);color:var(--slate)}

  .meta-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;font-size:12px}
  .meta-item{background:var(--surface-2);border:1px solid var(--border);border-radius:9px;padding:7px 10px}
  .meta-k{color:var(--text-3);font-size:11px}
  .meta-v{font-family:var(--mono);color:var(--text);font-weight:500;margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

  .checks-wrap{display:flex;flex-wrap:wrap;gap:6px;min-height:24px}
  .chk{
    font-family:var(--mono);font-size:11px;padding:3px 8px;border-radius:6px;
    border:1px solid var(--border);background:var(--surface-2);
  }
  .chk-ok{border-color:#a7f3d0;background:var(--green-soft);color:var(--green)}
  .chk-warn{border-color:#fde68a;background:var(--amber-soft);color:var(--amber)}
  .chk-fail{border-color:#fecaca;background:var(--red-soft);color:var(--red);font-weight:600}

  .docker-box{
    border:1px solid var(--border);border-radius:10px;background:var(--surface-2);
    padding:9px 11px;font-size:12px;
  }
  .docker-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
  .docker-stats{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--text-2)}
  .docker-list{
    margin-top:9px;padding-top:8px;border-top:1px solid var(--border);
    max-height:260px;overflow-y:auto;display:flex;flex-direction:column;gap:5px;
  }
  .ct-row{
    display:flex;align-items:center;justify-content:space-between;gap:8px;
    padding:5px 7px;border-radius:7px;background:#fff;border:1px solid var(--border);
  }
  .ct-row.ct-fail{border-color:#fecaca;background:var(--red-soft)}
  .ct-row.ct-warn{border-color:#fde68a;background:var(--amber-soft)}
  .ct-main{min-width:0;flex:1}
  .ct-name{font-family:var(--mono);font-size:11.5px;font-weight:600;color:var(--text);word-break:break-all}
  .ct-sub{font-size:11px;color:var(--text-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ct-right{display:flex;align-items:center;gap:5px;flex-shrink:0}
  .ct-tag{font-family:var(--mono);font-size:10.5px;padding:2px 6px;border-radius:5px;border:1px solid var(--border);background:var(--slate-soft);color:var(--slate)}
  .ct-tag.t-ok{border-color:#a7f3d0;background:var(--green-soft);color:var(--green)}
  .ct-tag.t-fail{border-color:#fecaca;background:#fff;color:var(--red);font-weight:600}
  .ct-tag.t-warn{border-color:#fde68a;background:#fff;color:var(--amber)}
  .ct-btn{
    padding:2px 7px;font-size:11px;border-radius:5px;border:1px solid var(--border);
    background:#fff;color:var(--text-2);cursor:pointer;
  }
  .ct-btn:hover{border-color:var(--blue);color:var(--blue)}

  .node-ft{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border)}
  .btn-group{display:flex;align-items:center;gap:5px;flex-wrap:wrap}

  /* 事件表格 */
  .table-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  th,td{padding:9px 12px;text-align:left;border-bottom:1px solid var(--border);vertical-align:top}
  th{background:var(--surface-2);color:var(--text-3);font-weight:500;font-size:11.5px;white-space:nowrap}
  td.mono{font-family:var(--mono);font-size:12px;white-space:nowrap}

  /* 弹窗 */
  .modal-bg{
    position:fixed;inset:0;background:rgba(15,23,42,.45);backdrop-filter:blur(2px);
    display:flex;align-items:center;justify-content:center;padding:16px;z-index:50;
  }
  .modal{
    width:100%;max-width:540px;background:var(--surface);border:1px solid var(--border);
    border-radius:16px;box-shadow:0 20px 50px rgba(15,23,42,.2);overflow:hidden;
    max-height:90vh;display:flex;flex-direction:column;
  }
  .modal-hd{padding:14px 18px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
  .modal-hd h3{margin:0;font-size:15px;font-weight:600}
  .modal-bd{padding:18px;overflow-y:auto}
  .modal-ft{padding:12px 18px;border-top:1px solid var(--border);display:flex;justify-content:flex-end;gap:8px;background:var(--surface-2)}

  pre.code-box{
    margin:0;padding:12px;border-radius:10px;background:#0f172a;color:#e2e8f0;
    font-family:var(--mono);font-size:12px;line-height:1.55;overflow-x:auto;white-space:pre;
  }
  .warn-banner{
    padding:10px 12px;border-radius:9px;background:var(--amber-soft);border:1px solid #fde68a;
    color:#92400e;font-size:12px;margin-bottom:12px;
  }
  .issue-sec{margin-bottom:14px}
  .issue-sec:last-child{margin-bottom:0}
  .issue-sec-hd{font-size:12px;font-weight:600;color:var(--text-2);margin-bottom:8px;display:flex;align-items:center;gap:6px}
  .issue-item{
    display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:9px 11px;border-radius:9px;border:1px solid #fecaca;background:var(--red-soft);
    margin-bottom:7px;
  }
  .issue-item:last-child{margin-bottom:0}
  .issue-item.is-warn{border-color:#fde68a;background:var(--amber-soft)}
  .issue-main{min-width:0;flex:1}
  .issue-title{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--text);word-break:break-all}
  .issue-sub{font-size:11.5px;color:var(--text-2);margin-top:2px;word-break:break-all}
  .issue-acts{display:flex;align-items:center;gap:5px;flex-shrink:0}
  .issue-empty{text-align:center;padding:24px 12px;color:var(--green);font-weight:600;font-size:13.5px}
  .toast{
    position:fixed;right:20px;bottom:20px;z-index:60;
    background:#0f172a;color:#fff;padding:10px 14px;border-radius:10px;
    font-size:13px;box-shadow:0 10px 25px rgba(15,23,42,.25);max-width:360px;
  }
  .toast.toast-err{background:var(--red)}
  .toast.toast-ok{background:#065f46}

  @media (max-width:860px){
    .kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  }
  @media (max-width:520px){
    .node-grid{grid-template-columns:1fr}
    .container{padding:14px}
  }
</style>
</head>
<body>

<!-- 登录页 -->
<div id="loginView" class="login-wrap hidden">
  <div class="login-card">
    <div class="brand-row">
      <div class="logo-box">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
      </div>
      <h1 class="login-title">域外心跳哨兵</h1>
    </div>
    <p class="login-sub">Cloudflare Workers + D1 · 独立故障域监控控制台</p>
    <div id="loginErr" class="err-box hidden"></div>
    <form id="loginForm">
      <div class="field">
        <label for="tokenInput">管理令牌（STATUS_TOKEN / ADMIN_TOKEN）</label>
        <input id="tokenInput" class="input" type="password" autocomplete="current-password" placeholder="输入部署时写入的管理密钥" required>
      </div>
      <label class="check-row">
        <input id="rememberChk" type="checkbox" checked>
        <span>记住在本设备浏览器中（localStorage）</span>
      </label>
      <button type="submit" class="btn btn-primary" style="width:100%">进入控制台</button>
    </form>
  </div>
</div>

<!-- 主控制台 -->
<div id="appView" class="hidden">
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="logo-box" style="width:32px;height:32px">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
        </div>
        <h1>域外心跳哨兵</h1>
        <span id="verPill" class="ver-pill">v-</span>
      </div>
      <div class="top-actions">
        <span id="clockTxt" class="clock">--:--:--</span>
        <button id="autoBtn" class="btn btn-sm" title="切换自动刷新">自动刷新: 开</button>
        <button id="refreshBtn" class="btn btn-sm">立即刷新</button>
        <button id="sweepBtn" class="btn btn-sm">立即巡检</button>
        <button id="logoutBtn" class="btn btn-sm btn-ghost">退出</button>
      </div>
    </div>
  </header>

  <main class="container">
    <!-- KPI -->
    <section class="kpi-grid">
      <div id="kpiUpCard" class="kpi kpi-green kpi-clickable" data-kf="UP" role="button" tabindex="0" title="点击筛选在线节点">
        <div class="kpi-label"><span>在线节点 (UP)</span><span class="kpi-hint">筛选在线</span></div>
        <div class="kpi-val" id="kpiUp">- / -</div>
        <div class="kpi-sub" id="kpiEnabled">已启用: -</div>
      </div>
      <div id="kpiRedCard" class="kpi kpi-red kpi-clickable" role="button" tabindex="0" title="点击查看全部失联节点、服务检查与容器异常明细">
        <div class="kpi-label"><span>失联节点 (DOWN)</span><span class="kpi-hint" id="kpiRedHint">点击排查</span></div>
        <div class="kpi-val" id="kpiDown">-</div>
        <div class="kpi-sub" id="kpiChecksFail">子检查失败项: -</div>
      </div>
      <div id="kpiMaintCard" class="kpi kpi-amber kpi-clickable" data-kf="MAINT" role="button" tabindex="0" title="点击筛选维护中节点">
        <div class="kpi-label"><span>维护窗口 (MAINT)</span><span class="kpi-hint">筛选维护</span></div>
        <div class="kpi-val" id="kpiMaint">-</div>
        <div class="kpi-sub" id="kpiPending">待首次上报: -</div>
      </div>
      <div class="kpi">
        <div class="kpi-label"><span>告警冗余通道</span></div>
        <div class="kpi-val" id="kpiChan">- / 4</div>
        <div class="kpi-sub">企微 → Telegram → Bark → 邮件</div>
      </div>
    </section>

    <!-- 巡检与通知策略 -->
    <section class="panel">
      <div class="panel-hd">
        <h2 class="panel-title">巡检与通知策略</h2>
        <span style="font-size:12px;color:var(--text-3)">开关即时生效，无需重新部署</span>
      </div>
      <div class="panel-bd">
        <div class="policy-list" id="policyList">
          <div class="policy-row">
            <div class="policy-info">
              <div class="policy-name">每日自检日报 <span id="dailyReportState" class="policy-state">已开启</span></div>
              <div class="policy-desc">每天 09:00 (CST) 发送通道健康日报并顺带巡检一次；「收不到日报 = 哨兵或通道异常」依赖此开关。关闭后不影响每分钟监控与故障告警。</div>
            </div>
            <button id="dailyReportSw" class="switch" role="switch" aria-checked="true" data-key="daily_report" aria-label="每日自检日报开关" title="开启 / 关闭每日自检日报"><span class="switch-knob"></span></button>
          </div>
          <div class="policy-row">
            <div class="policy-info">
              <div class="policy-name">每分钟自动巡检 <span id="autoSweepState" class="policy-state">已开启</span></div>
              <div class="policy-desc">自动判定节点失联、服务异常与容器异常并推送告警。关闭后仅保留控制台「立即巡检」手动触发，一般不建议关闭。</div>
            </div>
            <button id="autoSweepSw" class="switch" role="switch" aria-checked="true" data-key="auto_sweep" aria-label="每分钟自动巡检开关" title="开启 / 关闭每分钟自动巡检"><span class="switch-knob"></span></button>
          </div>
        </div>
      </div>
    </section>

    <!-- 告警通道测试 -->
    <section class="panel">
      <div class="panel-hd">
        <h2 class="panel-title">告警通道配置与联调</h2>
        <div class="btn-group" id="chanTestBtns">
          <button class="btn btn-sm btn-primary" data-ch="chain">按降级链发测试告警</button>
          <button class="btn btn-sm" data-ch="wecom">测企微</button>
          <button class="btn btn-sm" data-ch="telegram">测 TG</button>
          <button class="btn btn-sm" data-ch="bark">测 Bark</button>
          <button class="btn btn-sm" data-ch="email">测邮件</button>
        </div>
      </div>
      <div class="panel-bd">
        <div class="chan-row">
          <div class="chan-list" id="chanList"></div>
          <span style="font-size:12px;color:var(--text-3)">密钥保存在 Worker Secrets，前端仅显示启用状态</span>
        </div>
      </div>
    </section>

    <!-- 节点列表 -->
    <section class="panel">
      <div class="panel-hd">
        <h2 class="panel-title">节点监控与管理</h2>
        <button id="addNodeBtn" class="btn btn-primary btn-sm">+ 新增节点</button>
      </div>
      <div class="panel-bd">
        <div class="toolbar">
          <div class="tabs" id="filterTabs">
            <button class="tab active" data-f="ALL">全部</button>
            <button class="tab" data-f="ISSUE" id="tabIssue">仅看异常</button>
            <button class="tab" data-f="UP">在线</button>
            <button class="tab" data-f="DOWN">失联</button>
            <button class="tab" data-f="MAINT">维护中</button>
            <button class="tab" data-f="PENDING">待上报</button>
            <button class="tab" data-f="DISABLED">已禁用</button>
          </div>
          <span style="font-size:12px;color:var(--text-3)" id="nodeCountTxt"></span>
        </div>
        <div class="node-grid" id="nodeGrid"></div>
      </div>
    </section>

    <!-- 告警事件流水 -->
    <section class="panel">
      <div class="panel-hd">
        <h2 class="panel-title">告警与自检事件流水（最近 60 条）</h2>
        <div class="tabs" id="evTabs">
          <button class="tab active" data-ef="ALL">全部</button>
          <button class="tab" data-ef="ALERT">失联/恢复</button>
          <button class="tab" data-ef="CHECK">服务/容器</button>
          <button class="tab" data-ef="DAILY">自检日报</button>
          <button class="tab" data-ef="FAIL">发送失败</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>时间 (CST)</th><th>节点</th><th>事件类型</th><th>命中通道</th><th>状态</th><th>详情</th></tr>
          </thead>
          <tbody id="evTbody"></tbody>
        </table>
      </div>
    </section>
  </main>
</div>

<!-- 通用弹窗 -->
<div id="modalBg" class="modal-bg hidden">
  <div class="modal">
    <div class="modal-hd">
      <h3 id="modalTitle">标题</h3>
      <button id="modalCloseBtn" class="btn btn-sm btn-ghost">✕</button>
    </div>
    <div class="modal-bd" id="modalBody"></div>
    <div class="modal-ft" id="modalFoot"></div>
  </div>
</div>

<div id="toast" class="toast hidden"></div>

<script>
const LS_KEY = 'hb_sentinel_admin_token';
let token = localStorage.getItem(LS_KEY) || sessionStorage.getItem(LS_KEY) || '';
let state = { data: null, filter: 'ALL', evFilter: 'ALL', auto: true, fetchedAt: 0, expandedCt: new Set(), collapsedCt: new Set(), ctOnlyIssue: new Set(), ctShowAll: new Set(), issueModalOpen: false };
let timerRefresh = null;
let timerTick = null;

const $ = (id) => document.getElementById(id);
const escHtml = (v) => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const fmtDur = (s) => {
  if (s < 0) return '-';
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? h + 'h' : '') + (h || m ? m + 'm' : '') + r + 's';
};
const isChkIssue = (c) => !c.ok || c.state === 'FAIL';
const isCtIssue = (c) => !c.ignored && (c.alert_state === 'FAIL' || (c.baseline && c.fails > 0));
const hasNodeIssue = (n) => n.status === 'DOWN' || (n.checks || []).some(isChkIssue) || (Array.isArray(n.containers) && n.containers.some(isCtIssue));

function collectIssues() {
  const nodes = (state.data && state.data.nodes) || [];
  const downNodes = [];
  const issueChecks = [];
  const issueContainers = [];
  for (const n of nodes) {
    if (n.status === 'DOWN') downNodes.push(n);
    for (const c of (n.checks || [])) {
      if (isChkIssue(c)) issueChecks.push({ node: n, check: c });
    }
    for (const ct of (n.containers || [])) {
      if (isCtIssue(ct)) issueContainers.push({ node: n, container: ct });
    }
  }
  return { downNodes, issueChecks, issueContainers };
}

let toastTimer = null;
function showToast(msg, kind = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + (kind === 'err' ? 'toast-err' : 'toast-ok');
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, opt = {}) {
  const headers = Object.assign({ 'Authorization': 'Bearer ' + token }, opt.headers || {});
  if (opt.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const r = await fetch(path, { ...opt, headers });
  const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
  if (r.status === 401) {
    doLogout('管理令牌无效或已变更，请重新登录');
    throw new Error('unauthorized');
  }
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

function showLogin(errMsg = '') {
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
  if (errMsg) {
    $('loginErr').textContent = errMsg;
    $('loginErr').classList.remove('hidden');
  } else {
    $('loginErr').classList.add('hidden');
  }
}

function doLogout(msg = '') {
  token = '';
  localStorage.removeItem(LS_KEY);
  sessionStorage.removeItem(LS_KEY);
  clearInterval(timerRefresh);
  clearInterval(timerTick);
  showLogin(msg);
}

async function loadData(silent = false) {
  try {
    const data = await api('/api/overview');
    state.data = data;
    state.fetchedAt = Math.floor(Date.now() / 1000);
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    renderAll();
    if (state.issueModalOpen && !$('modalBg').classList.contains('hidden')) {
      openIssueModal();
    }
  } catch (e) {
    if (!silent && e.message !== 'unauthorized') showToast(e.message, 'err');
  }
}

function renderSettings() {
  const st = (state.data && state.data.settings) || { daily_report: 1, auto_sweep: 1 };
  const map = [
    ['daily_report', 'dailyReportSw', 'dailyReportState'],
    ['auto_sweep', 'autoSweepSw', 'autoSweepState'],
  ];
  for (const [key, swId, tagId] of map) {
    const on = !!st[key];
    const sw = $(swId);
    const tag = $(tagId);
    if (sw) { sw.setAttribute('aria-checked', on ? 'true' : 'false'); sw.disabled = false; }
    if (tag) { tag.textContent = on ? '已开启' : '已关闭'; tag.classList.toggle('off', !on); }
  }
}

function renderAll() {
  const d = state.data;
  if (!d) return;
  const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - state.fetchedAt);

  $('verPill').textContent = 'v' + d.version;
  $('clockTxt').textContent = '服务器 ' + d.ts_human;

  const s = d.summary;
  $('kpiUp').textContent = s.up + ' / ' + s.enabled;
  $('kpiEnabled').textContent = '容器运行 ' + (s.containers_running || 0) + '/' + (s.containers_total || 0) + ' · 基线 ' + (s.containers_tracked || 0);
  $('kpiDown').textContent = s.down;
  $('kpiChecksFail').textContent = '检查失败 ' + s.failing_checks + ' · 容器异常 ' + (s.containers_fail || 0);
  $('kpiMaint').textContent = s.maint;
  $('kpiPending').textContent = '待首次上报: ' + s.pending;

  const issues = collectIssues();
  const issueCount = issues.downNodes.length + issues.issueChecks.length + issues.issueContainers.length;
  const issueNodesCount = d.nodes.filter(hasNodeIssue).length;
  $('kpiRedCard').classList.toggle('kpi-has-issue', issueCount > 0);
  $('kpiRedHint').textContent = issueCount > 0 ? ('查看 ' + issueCount + ' 项异常 →') : '点击排查';
  const tabIssue = $('tabIssue');
  if (tabIssue) {
    tabIssue.textContent = issueNodesCount > 0 ? ('仅看异常 (' + issueNodesCount + ')') : '仅看异常';
    tabIssue.classList.toggle('tab-issue-hot', issueNodesCount > 0);
  }

  const chCount = (d.channels.wecom ? 1 : 0) + (d.channels.telegram ? 1 : 0) + (d.channels.bark ? 1 : 0) + (d.channels.email ? 1 : 0);
  $('kpiChan').textContent = chCount + ' / 4';

  const chanDefs = [
    ['企业微信 Webhook', d.channels.wecom],
    ['Telegram Bot', d.channels.telegram],
    ['Bark 推送', d.channels.bark],
    ['邮箱 SMTP', d.channels.email],
  ];
  $('chanList').innerHTML = chanDefs.map(([name, on]) =>
    '<span class="chan-chip"><span class="dot ' + (on ? 'dot-on' : 'dot-off') + '"></span>' +
    escHtml(name) + ' · <strong>' + (on ? '已配置' : '未配置') + '</strong></span>'
  ).join('');

  renderSettings();
  renderNodes(elapsed);
  renderEvents();
}

function renderNodes(elapsed) {
  const nodes = state.data.nodes.filter((n) => {
    if (state.filter === 'ALL') return true;
    if (state.filter === 'ISSUE') return hasNodeIssue(n);
    return n.status === state.filter;
  });
  $('nodeCountTxt').textContent = state.filter === 'ISSUE'
    ? ('异常筛选：' + nodes.length + ' / ' + state.data.nodes.length + ' 个节点')
    : ('显示 ' + nodes.length + ' / ' + state.data.nodes.length + ' 个节点');

  if (!nodes.length) {
    const emptyMsg = state.filter === 'ISSUE' ? '太棒了，当前没有失联节点、失败检查或异常容器' : '当前筛选下暂无节点';
    $('nodeGrid').innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:30px;color:var(--text-3);font-size:13px">' + emptyMsg + '</div>';
    return;
  }

  $('nodeGrid').innerHTML = nodes.map((n) => {
    const liveSilent = n.silent_s >= 0 ? n.silent_s + elapsed : -1;
    const liveMaint = n.maint_remaining_s > 0 ? Math.max(0, n.maint_remaining_s - elapsed) : 0;
    const checksHtml = n.checks.length
      ? n.checks.map((c) => {
          const cls = c.ok ? 'chk-ok' : (c.state === 'FAIL' ? 'chk-fail' : 'chk-warn');
          const txt = c.ok ? (c.id + ' ✓') : (c.id + ' ✗ ' + c.fails + '/3');
          return '<span class="chk ' + cls + '" title="响应码: ' + escHtml(c.code || '-') + '">' + escHtml(txt) + '</span>';
        }).join('')
      : '<span style="font-size:12px;color:var(--text-3)">无子服务检查项</span>';

    const cts = Array.isArray(n.containers) ? n.containers : [];
    let dockerHtml = '';
    if (cts.length) {
      const ctRun = cts.filter((c) => c.state === 'running' && c.health !== 'unhealthy').length;
      const ctBase = cts.filter((c) => c.baseline && !c.ignored).length;
      const ctFail = cts.filter(isCtIssue).length;
      const ctIg = cts.filter((c) => c.ignored).length;
      const onlyIssueCt = ctFail > 0 && cts.length > ctFail && (state.filter === 'ISSUE' ? !state.ctShowAll.has(n.id) : state.ctOnlyIssue.has(n.id));
      const shownCts = onlyIssueCt ? cts.filter(isCtIssue) : cts;
      const autoOpen = ctFail > 0 && !state.collapsedCt.has(n.id);
      const isOpen = state.expandedCt.has(n.id) || autoOpen;

      const listHtml = isOpen
        ? '<div class="docker-list">' + shownCts.map((c) => {
            const isFailing = !c.ignored && c.alert_state === 'FAIL';
            const isWarn = !c.ignored && !isFailing && c.baseline && c.fails > 0;
            const rowCls = isFailing ? 'ct-fail' : (isWarn ? 'ct-warn' : '');
            let tagCls = '';
            let tagTxt = c.state || '-';
            if (c.ignored) {
              tagTxt = '已忽略';
            } else if (!c.baseline) {
              tagTxt = (c.state || 'stopped') + '·未纳入';
            } else if (isFailing) {
              tagCls = 't-fail';
              tagTxt = (c.health === 'unhealthy' ? 'unhealthy' : c.state) + ' ✗ ' + c.fails + '/3';
            } else if (isWarn) {
              tagCls = 't-warn';
              tagTxt = c.state + ' ' + c.fails + '/3';
            } else {
              tagCls = 't-ok';
              tagTxt = c.health === 'healthy' ? 'healthy' : 'running';
            }
            let actBtn = '';
            if (c.agent_ignored) {
              actBtn = '<span class="ct-tag" title="由本地 DOCKER_IGNORE 忽略">本地忽略</span>';
            } else if (c.ignored) {
              actBtn = '<button class="ct-btn" data-cact="unignore" data-id="' + escHtml(n.id) + '" data-ct="' + escHtml(c.name) + '">恢复</button>';
            } else if (c.baseline) {
              actBtn = '<button class="ct-btn" data-cact="ignore" data-id="' + escHtml(n.id) + '" data-ct="' + escHtml(c.name) + '">忽略</button>';
            } else {
              actBtn = '<button class="ct-btn" data-cact="watch" data-id="' + escHtml(n.id) + '" data-ct="' + escHtml(c.name) + '">纳入</button>';
            }
            if (c.state === 'missing' || c.gone) {
              actBtn += '<button class="ct-btn" data-cact="cdel" data-id="' + escHtml(n.id) + '" data-ct="' + escHtml(c.name) + '">移除</button>';
            }
            const subTxt = c.gone && c.state !== 'missing'
              ? ((c.status || c.state || '-') + ' · 宿主机已移除')
              : (c.status || c.state || '-');
            return '<div class="ct-row ' + rowCls + '">' +
              '<div class="ct-main"><div class="ct-name">' + escHtml(c.name) + '</div><div class="ct-sub">' + escHtml(subTxt) + '</div></div>' +
              '<div class="ct-right"><span class="ct-tag ' + tagCls + '">' + escHtml(tagTxt) + '</span>' + actBtn + '</div>' +
            '</div>';
          }).join('') + '</div>'
        : '';

      dockerHtml = '<div class="docker-box">' +
        '<div class="docker-hd">' +
          '<div class="docker-stats">' +
            '<span><strong>Docker</strong> ' + ctRun + '/' + cts.length + ' 运行</span>' +
            '<span class="ct-tag">基线 ' + ctBase + '</span>' +
            (ctFail > 0 ? '<span class="ct-tag t-fail">异常 ' + ctFail + '</span>' : '') +
            (ctIg > 0 ? '<span class="ct-tag">忽略 ' + ctIg + '</span>' : '') +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:5px">' +
            (ctFail > 0 && cts.length > ctFail ? '<button class="ct-btn" data-cact="toggle-issue-ct" data-id="' + escHtml(n.id) + '">' + (onlyIssueCt ? ('显示全部 (' + cts.length + ')') : ('只看异常 (' + ctFail + ')')) + '</button>' : '') +
            '<button class="ct-btn" data-cact="toggle-ct" data-id="' + escHtml(n.id) + '">' + (isOpen ? '收起' : '容器清单 (' + cts.length + ')') + '</button>' +
          '</div>' +
        '</div>' +
        listHtml +
      '</div>';
    }

    const maintBtn = n.status === 'MAINT' && liveMaint > 0
      ? '<button class="btn btn-sm" data-act="maint" data-id="' + escHtml(n.id) + '" data-min="0">结束维护 (<span data-maint="' + escHtml(n.id) + '">' + fmtDur(liveMaint) + '</span>)</button>'
      : '<button class="btn btn-sm" data-act="maint" data-id="' + escHtml(n.id) + '" data-min="30">维护 30m</button>' +
        '<button class="btn btn-sm" data-act="maint" data-id="' + escHtml(n.id) + '" data-min="120">2h</button>';

    return '<article class="node-card ' + (n.status === 'DOWN' ? 'is-down' : '') + (n.status === 'DISABLED' ? ' is-disabled' : '') + '" data-node-id="' + escHtml(n.id) + '">' +
      '<div class="node-hd">' +
        '<div><h3 class="node-name">' + escHtml(n.label) + '</h3><div class="node-id">' + escHtml(n.id) + ' · 阈值 ' + n.threshold_s + 's · ' + escHtml(n.token_hint) + '</div></div>' +
        '<span class="badge b-' + escHtml(n.status) + '">' + escHtml(n.status) + '</span>' +
      '</div>' +
      '<div class="meta-grid">' +
        '<div class="meta-item"><div class="meta-k">最后心跳</div><div class="meta-v">' + escHtml(n.last_seen_human) + '</div></div>' +
        '<div class="meta-item"><div class="meta-k">静默时长</div><div class="meta-v" data-silent="' + escHtml(n.id) + '">' + (liveSilent < 0 ? '-' : fmtDur(liveSilent) + ' 前') + '</div></div>' +
        '<div class="meta-item"><div class="meta-k">系统 Uptime</div><div class="meta-v">' + (n.uptime_s ? fmtDur(n.uptime_s) : '-') + '</div></div>' +
        '<div class="meta-item"><div class="meta-k">Boot ID</div><div class="meta-v">' + escHtml(n.boot_id ? n.boot_id.slice(0, 12) : '-') + '</div></div>' +
      '</div>' +
      '<div class="checks-wrap">' + checksHtml + '</div>' +
      dockerHtml +
      '<div class="node-ft">' +
        '<div class="btn-group">' + maintBtn + '</div>' +
        '<div class="btn-group">' +
          '<button class="btn btn-sm" data-act="conf" data-id="' + escHtml(n.id) + '">配置示例</button>' +
          '<button class="btn btn-sm" data-act="edit" data-id="' + escHtml(n.id) + '">编辑</button>' +
        '</div>' +
      '</div>' +
    '</article>';
  }).join('');
}

function tickLiveCounters() {
  if (!state.data) return;
  const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - state.fetchedAt);
  for (const n of state.data.nodes) {
    const elS = document.querySelector('[data-silent="' + CSS.escape(n.id) + '"]');
    if (elS && n.silent_s >= 0) elS.textContent = fmtDur(n.silent_s + elapsed) + ' 前';
    const elM = document.querySelector('[data-maint="' + CSS.escape(n.id) + '"]');
    if (elM && n.maint_remaining_s > 0) elM.textContent = fmtDur(Math.max(0, n.maint_remaining_s - elapsed));
  }
}

function renderEvents() {
  const list = state.data.events.filter((e) => {
    if (state.evFilter === 'ALL') return true;
    if (state.evFilter === 'ALERT') return ['DOWN','DOWN_WHOLE','RECOVER'].includes(e.kind);
    if (state.evFilter === 'CHECK') return ['CHECK_FAIL','CHECK_RECOVER','CONTAINER_FAIL','CONTAINER_RECOVER'].includes(e.kind);
    if (state.evFilter === 'DAILY') return e.kind === 'DAILY';
    if (state.evFilter === 'FAIL') return !e.ok || e.channel === 'none';
    return true;
  });

  if (!list.length) {
    $('evTbody').innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-3);padding:20px">暂无匹配事件记录</td></tr>';
    return;
  }

  $('evTbody').innerHTML = list.map((e) =>
    '<tr>' +
      '<td class="mono">' + escHtml(e.ts_human) + '</td>' +
      '<td class="mono">' + escHtml(e.node_id || '全网/系统') + '</td>' +
      '<td class="mono">' + escHtml(e.kind) + '</td>' +
      '<td class="mono">' + escHtml(e.channel) + '</td>' +
      '<td>' + (e.ok ? '<span style="color:var(--green);font-weight:600">成功</span>' : '<span style="color:var(--red);font-weight:600">失败</span>') + '</td>' +
      '<td style="color:var(--text-2);max-width:340px;word-break:break-all">' + escHtml(e.detail || '-') + '</td>' +
    '</tr>'
  ).join('');
}

function openModal(title, bodyHtml, footButtons, isIssue = false) {
  state.issueModalOpen = !!isIssue;
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  const foot = $('modalFoot');
  foot.innerHTML = '';
  for (const b of footButtons) {
    const btn = document.createElement('button');
    btn.className = b.cls || 'btn';
    btn.textContent = b.text;
    btn.addEventListener('click', b.onClick);
    foot.appendChild(btn);
  }
  $('modalBg').classList.remove('hidden');
}

function closeModal() {
  state.issueModalOpen = false;
  $('modalBg').classList.add('hidden');
}

function setNodeFilter(f, scrollToGrid = false) {
  state.filter = f;
  document.querySelectorAll('#filterTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.f === f));
  renderAll();
  if (scrollToGrid) {
    const el = $('filterTabs');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function focusNode(nodeId) {
  closeModal();
  const n = (state.data && state.data.nodes || []).find((x) => x.id === nodeId);
  if (n && state.filter !== 'ALL' && !(state.filter === 'ISSUE' ? hasNodeIssue(n) : n.status === state.filter)) {
    state.filter = 'ALL';
    document.querySelectorAll('#filterTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.f === 'ALL'));
  }
  state.expandedCt.add(nodeId);
  state.collapsedCt.delete(nodeId);
  renderAll();
  const card = document.querySelector('.node-card[data-node-id="' + CSS.escape(nodeId) + '"]');
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('node-highlight');
    setTimeout(() => card.classList.remove('node-highlight'), 2200);
  }
}

function openIssueModal() {
  if (!state.data) return;
  const { downNodes, issueChecks, issueContainers } = collectIssues();
  const total = downNodes.length + issueChecks.length + issueContainers.length;
  const issueNodesCount = state.data.nodes.filter(hasNodeIssue).length;
  const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - state.fetchedAt);

  let body = '';
  if (!total) {
    body = '<div class="issue-empty">✓ 当前所有节点、服务检查与基线容器均运行正常，暂无异常项</div>';
  } else {
    if (downNodes.length) {
      body += '<div class="issue-sec"><div class="issue-sec-hd">失联节点 (' + downNodes.length + ')</div>' +
        downNodes.map((n) => {
          const liveSilent = n.silent_s >= 0 ? n.silent_s + elapsed : -1;
          return '<div class="issue-item">' +
            '<div class="issue-main">' +
              '<div class="issue-title">' + escHtml(n.label) + ' (' + escHtml(n.id) + ')</div>' +
              '<div class="issue-sub">最后心跳: ' + escHtml(n.last_seen_human) + (liveSilent >= 0 ? ' · 已静默 ' + fmtDur(liveSilent) : '') + '</div>' +
            '</div>' +
            '<div class="issue-acts"><button class="btn btn-sm" data-iact="focus" data-id="' + escHtml(n.id) + '">定位节点</button></div>' +
          '</div>';
        }).join('') +
      '</div>';
    }
    if (issueChecks.length) {
      body += '<div class="issue-sec"><div class="issue-sec-hd">子服务检查异常 (' + issueChecks.length + ')</div>' +
        issueChecks.map(({ node, check }) => {
          const isWarn = check.state !== 'FAIL';
          return '<div class="issue-item ' + (isWarn ? 'is-warn' : '') + '">' +
            '<div class="issue-main">' +
              '<div class="issue-title">' + escHtml(node.label) + ' · ' + escHtml(check.id) + '</div>' +
              '<div class="issue-sub">状态: ' + escHtml(check.state) + ' (' + check.fails + '/3) · 响应码: ' + escHtml(check.code || '-') + '</div>' +
            '</div>' +
            '<div class="issue-acts"><button class="btn btn-sm" data-iact="focus" data-id="' + escHtml(node.id) + '">定位节点</button></div>' +
          '</div>';
        }).join('') +
      '</div>';
    }
    if (issueContainers.length) {
      body += '<div class="issue-sec"><div class="issue-sec-hd">Docker 容器异常 (' + issueContainers.length + ')</div>' +
        issueContainers.map(({ node, container: c }) => {
          const isWarn = c.alert_state !== 'FAIL';
          const reason = c.health === 'unhealthy' ? 'unhealthy' : (c.state || 'stopped');
          const subTxt = c.gone && c.state !== 'missing'
            ? ((c.status || c.state || '-') + ' · 宿主机已移除')
            : (c.status || c.state || '-');
          let acts = '';
          if (!c.agent_ignored) {
            acts += '<button class="ct-btn" data-iact="ignore" data-id="' + escHtml(node.id) + '" data-ct="' + escHtml(c.name) + '">忽略</button>';
          }
          if (c.state === 'missing' || c.gone) {
            acts += '<button class="ct-btn" data-iact="cdel" data-id="' + escHtml(node.id) + '" data-ct="' + escHtml(c.name) + '">移除</button>';
          }
          acts += '<button class="btn btn-sm" data-iact="focus" data-id="' + escHtml(node.id) + '">定位</button>';
          return '<div class="issue-item ' + (isWarn ? 'is-warn' : '') + '">' +
            '<div class="issue-main">' +
              '<div class="issue-title">' + escHtml(node.label) + ' / ' + escHtml(c.name) + '</div>' +
              '<div class="issue-sub">' + escHtml(reason) + ' · ' + c.fails + '/3 · ' + escHtml(subTxt) + '</div>' +
            '</div>' +
            '<div class="issue-acts">' + acts + '</div>' +
          '</div>';
        }).join('') +
      '</div>';
    }
  }

  const btns = [];
  if (issueNodesCount > 0) {
    btns.push({
      text: '在节点列表中筛选异常 (' + issueNodesCount + ')',
      cls: 'btn btn-primary',
      onClick: () => {
        closeModal();
        setNodeFilter('ISSUE', true);
      },
    });
  }
  btns.push({ text: '关闭', cls: issueNodesCount > 0 ? 'btn' : 'btn btn-primary', onClick: closeModal });
  openModal('异常明细排查' + (total ? ' · 共 ' + total + ' 项' : ''), body, btns, true);
}

function buildConfText(nodeId, tok) {
  const endpoint = window.location.origin + '/hb';
  return '# /etc/hb-agent.conf\\n' +
    'SENTINEL_URL=' + endpoint + '\\n' +
    'NODE_ID=' + nodeId + '\\n' +
    'NODE_TOKEN=' + (tok || '<填入该节点当前 Token，或点击编辑→轮换 Token>') + '\\n' +
    'TIMEOUT=4\\n' +
    'CHECKS=disk|disk:/|85;ssh|tcp:127.0.0.1:22|open\\n';
}

function copyText(txt) {
  navigator.clipboard.writeText(txt).then(
    () => showToast('已复制到剪贴板'),
    () => showToast('复制失败，请手动选中复制', 'err')
  );
}

function openAddModal() {
  openModal('新增监控节点',
    '<div class="field"><label>节点 ID（唯一英文标识，如 nas-2、ubuntu）</label><input id="fNodeId" class="input" placeholder="例如 ubuntu" required></div>' +
    '<div class="field"><label>显示名称</label><input id="fLabel" class="input" placeholder="例如 Ubuntu .18"></div>' +
    '<div class="field"><label>失联判定阈值（秒，建议 180~300）</label><input id="fThr" class="input" type="number" min="60" max="3600" value="180" required></div>',
    [
      { text: '取消', onClick: closeModal },
      { text: '创建并生成 Token', cls: 'btn btn-primary', onClick: submitAddNode },
    ]
  );
}

async function submitAddNode() {
  const id = $('fNodeId').value.trim().toLowerCase();
  const label = $('fLabel').value.trim() || id;
  const threshold_s = Number($('fThr').value) || 180;
  try {
    const res = await api('/api/nodes', { method: 'POST', body: JSON.stringify({ id, label, threshold_s }) });
    showToast('节点 ' + res.node.id + ' 已创建');
    await loadData(true);
    showTokenResultModal(res.node.id, res.node.label, res.node.token, '节点创建成功 · 请立即保存配置');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

function showTokenResultModal(nodeId, label, tok, title) {
  const conf = buildConfText(nodeId, tok);
  openModal(title,
    '<div class="warn-banner">安全提示：节点 Token 仅完整展示这一次，关闭弹窗后服务端仅保留脱敏摘要。</div>' +
    '<div class="field"><label>节点 ' + escHtml(label) + ' (' + escHtml(nodeId) + ') 的客户端配置 /etc/hb-agent.conf</label>' +
    '<pre class="code-box" id="confPre">' + escHtml(conf) + '</pre></div>',
    [
      { text: '复制完整配置', onClick: () => copyText($('confPre').textContent) },
      { text: '我已保存', cls: 'btn btn-primary', onClick: closeModal },
    ]
  );
}

function openConfModal(nodeId) {
  const conf = buildConfText(nodeId, '');
  openModal('客户端配置模板 · ' + nodeId,
    '<p style="font-size:12.5px;color:var(--text-2);margin:0 0 10px">如忘记该节点 Token，可在「编辑 → 轮换 Token」中重新生成。</p>' +
    '<pre class="code-box" id="confPre">' + escHtml(conf) + '</pre>',
    [
      { text: '复制模板', onClick: () => copyText($('confPre').textContent) },
      { text: '关闭', cls: 'btn btn-primary', onClick: closeModal },
    ]
  );
}

function openEditModal(nodeId) {
  const n = state.data.nodes.find((x) => x.id === nodeId);
  if (!n) return;
  openModal('编辑节点 · ' + n.label,
    '<div class="field"><label>显示名称</label><input id="eLabel" class="input" value="' + escHtml(n.label) + '"></div>' +
    '<div class="field"><label>失联判定阈值（秒）</label><input id="eThr" class="input" type="number" min="60" max="3600" value="' + n.threshold_s + '"></div>' +
    '<label class="check-row"><input id="eEnabled" type="checkbox" ' + (n.enabled ? 'checked' : '') + '><span>启用此节点（取消勾选将暂停对该节点的失联告警与心跳接收）</span></label>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border)">' +
      '<button id="btnRotate" class="btn btn-sm">轮换 Token</button>' +
      '<button id="btnDelete" class="btn btn-sm btn-danger">删除此节点</button>' +
    '</div>',
    [
      { text: '取消', onClick: closeModal },
      { text: '保存更改', cls: 'btn btn-primary', onClick: () => submitEditNode(n.id) },
    ]
  );
  $('btnRotate').addEventListener('click', () => rotateNodeToken(n.id));
  $('btnDelete').addEventListener('click', () => deleteNode(n.id));
}

async function submitEditNode(nodeId) {
  try {
    await api('/api/nodes/' + encodeURIComponent(nodeId), {
      method: 'PATCH',
      body: JSON.stringify({
        label: $('eLabel').value.trim(),
        threshold_s: Number($('eThr').value) || 180,
        enabled: $('eEnabled').checked,
      }),
    });
    closeModal();
    showToast('节点配置已更新');
    await loadData(true);
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function rotateNodeToken(nodeId) {
  if (!confirm('确认轮换节点 "' + nodeId + '" 的 Token？轮换后旧客户端配置将立即失效，需同步更新该机器上的 /etc/hb-agent.conf。')) return;
  try {
    const res = await api('/api/nodes/' + encodeURIComponent(nodeId) + '/rotate-token', { method: 'POST' });
    await loadData(true);
    showTokenResultModal(res.id, res.label, res.token, 'Token 已轮换 · 请更新客户端');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function deleteNode(nodeId) {
  if (!confirm('确认永久删除节点 "' + nodeId + '"？其当前状态与检查缓存将一并清除。')) return;
  try {
    await api('/api/nodes/' + encodeURIComponent(nodeId), { method: 'DELETE' });
    closeModal();
    showToast('节点 ' + nodeId + ' 已删除');
    await loadData(true);
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function setMaint(nodeId, minutes) {
  try {
    const res = await api('/api/nodes/' + encodeURIComponent(nodeId) + '/maint', {
      method: 'POST',
      body: JSON.stringify({ minutes }),
    });
    showToast(minutes === 0 ? (nodeId + ' 已结束维护') : (nodeId + ' 已进入维护至 ' + res.until_human));
    await loadData(true);
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function testAlert(channel) {
  try {
    const res = await api('/api/test-alert', { method: 'POST', body: JSON.stringify({ channel }) });
    if (res.ok) showToast('测试告警已通过 [' + res.channel + '] 发出');
    else showToast('通道测试失败：' + (res.detail || '未配置或请求失败'), 'err');
    await loadData(true);
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function toggleSetting(key) {
  const cur = (state.data && state.data.settings) || {};
  const next = !cur[key];
  const sw = document.querySelector('.switch[data-key="' + key + '"]');
  if (sw) sw.disabled = true;
  const name = key === 'daily_report' ? '每日自检日报' : '每分钟自动巡检';
  try {
    const payload = {};
    payload[key] = next;
    const res = await api('/api/settings', { method: 'POST', body: JSON.stringify(payload) });
    showToast(name + (res.settings[key] ? ' 已开启' : ' 已关闭（立即生效）'));
    await loadData(true);
  } catch (e) {
    showToast('切换失败：' + e.message, 'err');
    renderSettings();
  }
}

// 事件绑定（全部通过事件委托，避免内联转义问题）
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = $('tokenInput').value.trim();
  if (!val) return;
  token = val;
  if ($('rememberChk').checked) {
    localStorage.setItem(LS_KEY, token);
    sessionStorage.removeItem(LS_KEY);
  } else {
    sessionStorage.setItem(LS_KEY, token);
    localStorage.removeItem(LS_KEY);
  }
  await loadData(false);
  startTimers();
});

$('logoutBtn').addEventListener('click', () => doLogout());
$('refreshBtn').addEventListener('click', () => loadData(false));
$('addNodeBtn').addEventListener('click', openAddModal);
$('modalCloseBtn').addEventListener('click', closeModal);
$('modalBg').addEventListener('click', (e) => { if (e.target === $('modalBg')) closeModal(); });

$('sweepBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/sweep', { method: 'POST' });
    showToast('巡检完成：在线 ' + r.alive + '/' + r.total + '，新触发失联 ' + r.newly_down);
    await loadData(true);
  } catch (e) { showToast(e.message, 'err'); }
});

$('autoBtn').addEventListener('click', () => {
  state.auto = !state.auto;
  $('autoBtn').textContent = '自动刷新: ' + (state.auto ? '开' : '关');
});

$('chanTestBtns').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-ch]');
  if (btn) testAlert(btn.dataset.ch);
});

$('policyList').addEventListener('click', (e) => {
  const sw = e.target.closest('.switch[data-key]');
  if (sw && !sw.disabled) toggleSetting(sw.dataset.key);
});

async function containerAction(nodeId, name, action) {
  try {
    if (action === 'cdel') {
      await api('/api/nodes/' + encodeURIComponent(nodeId) + '/containers/' + encodeURIComponent(name), { method: 'DELETE' });
      showToast('已移除容器记录 ' + name);
    } else {
      await api('/api/nodes/' + encodeURIComponent(nodeId) + '/containers/' + encodeURIComponent(name), {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      const msg = action === 'ignore' ? '已忽略 ' + name : (action === 'unignore' ? '已恢复监控 ' + name : '已纳入基线 ' + name);
      showToast(msg);
    }
    await loadData(true);
  } catch (e) {
    showToast(e.message, 'err');
  }
}

$('kpiRedCard').addEventListener('click', openIssueModal);
$('kpiRedCard').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIssueModal(); }
});
for (const cid of ['kpiUpCard', 'kpiMaintCard']) {
  const el = $(cid);
  const trigger = () => {
    const f = el.dataset.kf;
    setNodeFilter(state.filter === f ? 'ALL' : f, true);
  };
  el.addEventListener('click', trigger);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); trigger(); }
  });
}

$('modalBody').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-iact]');
  if (!btn) return;
  const { iact, id, ct } = btn.dataset;
  if (iact === 'focus') focusNode(id);
  else if (iact === 'ignore' || iact === 'cdel') containerAction(id, ct, iact);
});

$('nodeGrid').addEventListener('click', (e) => {
  const cbtn = e.target.closest('button[data-cact]');
  if (cbtn) {
    const { cact, id, ct } = cbtn.dataset;
    if (cact === 'toggle-ct') {
      const n = state.data && state.data.nodes.find((x) => x.id === id);
      const ctFail = n && Array.isArray(n.containers) ? n.containers.filter(isCtIssue).length : 0;
      const isOpen = state.expandedCt.has(id) || (ctFail > 0 && !state.collapsedCt.has(id));
      if (isOpen) {
        state.expandedCt.delete(id);
        state.collapsedCt.add(id);
      } else {
        state.expandedCt.add(id);
        state.collapsedCt.delete(id);
      }
      renderAll();
    } else if (cact === 'toggle-issue-ct') {
      if (state.filter === 'ISSUE') {
        if (state.ctShowAll.has(id)) state.ctShowAll.delete(id);
        else state.ctShowAll.add(id);
      } else {
        if (state.ctOnlyIssue.has(id)) state.ctOnlyIssue.delete(id);
        else state.ctOnlyIssue.add(id);
      }
      state.expandedCt.add(id);
      state.collapsedCt.delete(id);
      renderAll();
    } else {
      containerAction(id, ct, cact);
    }
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const { act, id, min } = btn.dataset;
  if (act === 'maint') setMaint(id, Number(min));
  else if (act === 'conf') openConfModal(id);
  else if (act === 'edit') openEditModal(id);
});

$('filterTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  setNodeFilter(btn.dataset.f);
});

$('evTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  state.evFilter = btn.dataset.ef;
  document.querySelectorAll('#evTabs .tab').forEach((t) => t.classList.toggle('active', t === btn));
  renderEvents();
});

function startTimers() {
  clearInterval(timerRefresh);
  clearInterval(timerTick);
  timerRefresh = setInterval(() => { if (state.auto && token) loadData(true); }, 30000);
  timerTick = setInterval(tickLiveCounters, 1000);
}

if (token) {
  loadData(false).then(startTimers).catch(() => {});
} else {
  showLogin();
}
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// ---------- 入口 ----------

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    // 公开端点
    if (pathname === '/hb' && request.method === 'POST') return handleHeartbeat(request, env);
    if (pathname === '/health' && request.method === 'GET') return json({ ok: true, v: VERSION, ts: now() });

    // Web 管理控制台首页
    if ((pathname === '/' || pathname === '/admin') && request.method === 'GET') {
      return renderAdminHtml();
    }

    // 兼容旧轻量状态页 & 快捷维护端点
    if (pathname === '/status' && request.method === 'GET') return handleStatus(request, env);
    if (pathname === '/maint' && request.method === 'POST') return handleMaint(request, env);

    // 管理控制台 API（统一 Bearer Token 鉴权）
    if (pathname.startsWith('/api/')) {
      const denied = requireAdmin(request, env);
      if (denied) return denied;

      if (pathname === '/api/overview' && request.method === 'GET') return apiOverview(env);
      if (pathname === '/api/settings' && request.method === 'GET') return json({ ok: true, settings: await getSettings(env) });
      if (pathname === '/api/settings' && request.method === 'POST') return apiUpdateSettings(request, env);
      if (pathname === '/api/nodes' && request.method === 'POST') return apiCreateNode(request, env);
      if (pathname === '/api/test-alert' && request.method === 'POST') return apiTestAlert(request, env);
      if (pathname === '/api/sweep' && request.method === 'POST') return json({ ok: true, ...(await runSweep(env, 'manual')) });

      const mNode = pathname.match(/^\/api\/nodes\/([^/]+)$/);
      if (mNode) {
        const nodeId = decodeURIComponent(mNode[1]);
        if (request.method === 'PATCH') return apiUpdateNode(request, env, nodeId);
        if (request.method === 'DELETE') return apiDeleteNode(env, nodeId);
      }

      const mRotate = pathname.match(/^\/api\/nodes\/([^/]+)\/rotate-token$/);
      if (mRotate && request.method === 'POST') {
        return apiRotateToken(env, decodeURIComponent(mRotate[1]));
      }

      const mMaint = pathname.match(/^\/api\/nodes\/([^/]+)\/maint$/);
      if (mMaint && request.method === 'POST') {
        return apiNodeMaint(request, env, decodeURIComponent(mMaint[1]));
      }

      const mCt = pathname.match(/^\/api\/nodes\/([^/]+)\/containers\/([^/]+)$/);
      if (mCt) {
        const nodeId = decodeURIComponent(mCt[1]);
        const cName = decodeURIComponent(mCt[2]);
        if (request.method === 'POST') return apiContainerAction(request, env, nodeId, cName);
        if (request.method === 'DELETE') return apiDeleteContainer(env, nodeId, cName);
      }

      return json({ ok: false, error: 'api not found' }, 404);
    }

    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSweep(env, event.cron));
  },
};
