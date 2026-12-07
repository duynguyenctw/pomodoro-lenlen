// Pomodoro Len Len — Cloudflare Worker: static site + tiny account & sync API backed by D1.
const TOKEN_DAYS = 30;
const MAX_BODY = 2_000_000;
const MAX_SESSIONS = 50000;
const USER_RE = /^[a-z0-9_.-]{3,32}$/;
// Leaderboard days, weeks (from Monday) and months are counted in one time zone for everyone: Vietnam, UTC+7.
const TZ_MIN = 420;
const dayKey = (t) => new Date(t + TZ_MIN * 60000).toISOString().slice(0, 10);

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

// The browser already stretched the password (PBKDF2-SHA256, 200k rounds, salted with the username) and sends
// only that 64-hex key, so the expensive part never counts against the Workers free plan's ~10 ms CPU limit.
// Here we add a per-user random salt and one SHA-256 so a leaked table cannot be replayed as login keys.
const KEY_RE = /^[0-9a-f]{64}$/;
const hashPassword = (key, saltHex) => sha256(saltHex + ":" + key);
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (status, error) => json({ error }, status);

async function readJson(req) {
  const len = +req.headers.get("content-length") || 0;
  if (len > MAX_BODY) throw fail(413, "Dữ liệu quá lớn.");
  const text = await req.text();
  if (text.length > MAX_BODY) throw fail(413, "Dữ liệu quá lớn.");
  try { return JSON.parse(text || "{}"); } catch { throw fail(400, "JSON không hợp lệ."); }
}

async function issueToken(env, username) {
  const token = randHex(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM tokens WHERE username = ? AND expires < ?").bind(username, now),
    env.DB.prepare("INSERT INTO tokens (token_hash, username, expires) VALUES (?, ?, ?)")
      .bind(await sha256(token), username, now + TOKEN_DAYS * 864e5),
  ]);
  return token;
}

async function auth(req, env) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer ([0-9a-f]{64})$/);
  if (!m) throw fail(401, "Chưa đăng nhập.");
  const th = await sha256(m[1]);
  const row = await env.DB.prepare("SELECT username, expires FROM tokens WHERE token_hash = ?").bind(th).first();
  if (!row || row.expires < Date.now()) throw fail(401, "Phiên đăng nhập đã hết hạn.");
  return { username: row.username, tokenHash: th };
}

function cleanCreds(body) {
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!USER_RE.test(username)) throw fail(400, "Tên đăng nhập 3–32 ký tự: chữ thường, số, dấu . _ -");
  if (!KEY_RE.test(password)) throw fail(400, "Trang đã cũ, hãy tải lại trang rồi thử lại.");
  return { username, password };
}

// ---- data merge: sessions are a union (deduped), settings/presets last-writer-wins ----
function cleanSession(s) {
  if (!s || typeof s.t !== "number" || typeof s.d !== "number" || !isFinite(s.t) || !isFinite(s.d)) return null;
  if (s.d < 0 || s.d > 86400 || s.t > Date.now() + 864e5) return null;
  return { t: Math.round(s.t), d: Math.round(s.d), task: String(s.task || "").slice(0, 80), full: !!s.full };
}
function merge(a, b) {
  const wipedAt = Math.max(+a.wipedAt || 0, +b.wipedAt || 0);
  const map = new Map();
  for (const raw of [...(a.sessions || []), ...(b.sessions || [])]) {
    const s = cleanSession(raw);
    if (s && s.t >= wipedAt) map.set(s.t + ":" + s.d, s);
  }
  const sessions = [...map.values()].sort((x, y) => x.t - y.t).slice(-MAX_SESSIONS);
  const pick = (k) => ((+b[k + "At"] || 0) > (+a[k + "At"] || 0) ? [b[k], +b[k + "At"]] : [a[k], +a[k + "At"] || 0]);
  const [settings, settingsAt] = pick("settings");
  const [presets, presetsAt] = pick("presets");
  const earned = [...new Set([...(a.earned || []), ...(b.earned || [])].map(String))].slice(0, 200);
  return {
    sessions, wipedAt, earned,
    settings: settings && typeof settings === "object" ? settings : null, settingsAt,
    presets: Array.isArray(presets) ? presets.slice(0, 100) : null, presetsAt,
  };
}

// Tables are created on first use, so no manual `d1 execute` step is needed after deploying.
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, created INTEGER NOT NULL, fails INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS tokens (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS tokens_user ON tokens(username)",
  "CREATE TABLE IF NOT EXISTS data (username TEXT PRIMARY KEY, body TEXT NOT NULL, updated INTEGER NOT NULL)",
  // Per-user focus seconds per day (UTC+7), kept up to date on every sync: the leaderboard only sums these rows.
  "CREATE TABLE IF NOT EXISTS daily (username TEXT NOT NULL, day TEXT NOT NULL, secs INTEGER NOT NULL, PRIMARY KEY (username, day))",
  "CREATE INDEX IF NOT EXISTS daily_day ON daily(day)",
  "CREATE TABLE IF NOT EXISTS prefs (username TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0)",
];

// Leaderboard results are cached in memory for a minute per Worker instance, so a busy page does not rescan D1.
const lbCache = new Map();
function rangeStart(range) {
  const n = new Date(Date.now() + TZ_MIN * 60000);
  const day = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
  if (range === "day") return day(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  if (range === "week") return day(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() - ((n.getUTCDay() + 6) % 7));
  if (range === "month") return day(n.getUTCFullYear(), n.getUTCMonth(), 1);
  return "0000-00-00";
}
let schemaReady = null;
function ensureSchema(env) {
  schemaReady ??= env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

async function api(req, env, path) {
  const method = req.method;
  if (path !== "/api/ping") await ensureSchema(env);
  if (path === "/api/ping") return json({ ok: true, app: "pomodoro-len-len" });

  if (path === "/api/register" && method === "POST") {
    const { username, password } = cleanCreds(await readJson(req));
    const salt = randHex(16);
    const hash = await hashPassword(password, salt);
    try {
      await env.DB.prepare("INSERT INTO users (username, salt, hash, created) VALUES (?, ?, ?, ?)")
        .bind(username, salt, hash, Date.now()).run();
    } catch {
      return fail(409, "Tên đăng nhập này đã có người dùng.");
    }
    return json({ username, token: await issueToken(env, username) });
  }

  if (path === "/api/login" && method === "POST") {
    const { username, password } = cleanCreds(await readJson(req));
    const u = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
    const now = Date.now();
    if (u && u.locked_until > now)
      return fail(429, `Đăng nhập sai quá nhiều lần. Thử lại sau ${Math.ceil((u.locked_until - now) / 60000)} phút.`);
    const ok = u ? safeEqual(await hashPassword(password, u.salt), u.hash) : false;
    if (!ok) {
      if (u) {
        const fails = u.fails + 1;
        await env.DB.prepare("UPDATE users SET fails = ?, locked_until = ? WHERE username = ?")
          .bind(fails >= 10 ? 0 : fails, fails >= 10 ? now + 15 * 60000 : 0, username).run();
      }
      return fail(401, "Sai tên đăng nhập hoặc mật khẩu.");
    }
    if (u.fails) await env.DB.prepare("UPDATE users SET fails = 0 WHERE username = ?").bind(username).run();
    return json({ username, token: await issueToken(env, username) });
  }

  if (path === "/api/logout" && method === "POST") {
    const { tokenHash } = await auth(req, env);
    await env.DB.prepare("DELETE FROM tokens WHERE token_hash = ?").bind(tokenHash).run();
    return json({ ok: true });
  }

  if (path === "/api/me" && method === "GET") {
    const { username } = await auth(req, env);
    return json({ username });
  }

  if (path === "/api/password" && method === "POST") {
    const { username, tokenHash } = await auth(req, env);
    const body = await readJson(req);
    const u = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
    if (!u || !safeEqual(await hashPassword(String(body.old || ""), u.salt), u.hash)) return fail(401, "Mật khẩu hiện tại không đúng.");
    const next = String(body.new || "");
    if (!KEY_RE.test(next)) return fail(400, "Trang đã cũ, hãy tải lại trang rồi thử lại.");
    const salt = randHex(16);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET salt = ?, hash = ?, fails = 0 WHERE username = ?").bind(salt, await hashPassword(next, salt), username),
      env.DB.prepare("DELETE FROM tokens WHERE username = ? AND token_hash != ?").bind(username, tokenHash), // sign out other devices
    ]);
    return json({ ok: true });
  }

  if (path === "/api/sync" && method === "POST") {
    const { username } = await auth(req, env);
    const incoming = await readJson(req);
    const row = await env.DB.prepare("SELECT body FROM data WHERE username = ?").bind(username).first();
    const old = row ? JSON.parse(row.body) : {};
    const merged = merge(old, incoming);
    // Recompute daily totals only for days that gained sessions; everything after a wipe or on first run.
    const rebuild = !old.dailyV || merged.wipedAt > (+old.wipedAt || 0);
    const known = new Set((old.sessions || []).map((x) => x.t + ":" + x.d));
    const touched = new Set(merged.sessions.filter((x) => rebuild || !known.has(x.t + ":" + x.d)).map((x) => dayKey(x.t)));
    const totals = {};
    for (const x of merged.sessions) {
      const k = dayKey(x.t);
      if (touched.has(k)) totals[k] = Math.min(86400, (totals[k] || 0) + x.d);
    }
    merged.dailyV = 1;
    const stmts = [
      env.DB.prepare(
        "INSERT INTO data (username, body, updated) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET body = excluded.body, updated = excluded.updated"
      ).bind(username, JSON.stringify(merged), Date.now()),
    ];
    if (rebuild) stmts.push(env.DB.prepare("DELETE FROM daily WHERE username = ?").bind(username));
    if (touched.size)
      stmts.push(env.DB.prepare(
        "INSERT INTO daily (username, day, secs) SELECT ?, key, value FROM json_each(?) WHERE true ON CONFLICT(username, day) DO UPDATE SET secs = excluded.secs"
      ).bind(username, JSON.stringify(totals)));
    await env.DB.batch(stmts);
    if (touched.size || rebuild) lbCache.clear();
    return json(merged);
  }

  if (path === "/api/leaderboard" && method === "GET") {
    const { username } = await auth(req, env);
    const range = new URL(req.url).searchParams.get("range") || "week";
    if (!["day", "week", "month", "all"].includes(range)) return fail(400, "Khoảng thời gian không hợp lệ.");
    const from = rangeStart(range);
    let cached = lbCache.get(range);
    if (!cached || cached.from !== from || Date.now() - cached.at > 60000) {
      const { results } = await env.DB.prepare(
        "SELECT username AS u, SUM(secs) AS s FROM daily WHERE day >= ? AND username NOT IN (SELECT username FROM prefs WHERE hidden = 1) GROUP BY username HAVING s > 0 ORDER BY s DESC, u LIMIT 500"
      ).bind(from).all();
      cached = { at: Date.now(), from, rows: results };
      lbCache.set(range, cached);
    }
    const rows = cached.rows;
    const i = rows.findIndex((r) => r.u === username);
    const pref = await env.DB.prepare("SELECT hidden FROM prefs WHERE username = ?").bind(username).first();
    const mine = i >= 0 ? rows[i].s
      : (await env.DB.prepare("SELECT COALESCE(SUM(secs), 0) AS s FROM daily WHERE username = ? AND day >= ?").bind(username, from).first()).s;
    return json({
      range, from, total: rows.length,
      top: rows.slice(0, 50).map((r, k) => ({ rank: k + 1, user: r.u, secs: r.s })),
      me: { rank: i >= 0 ? i + 1 : null, secs: mine, hidden: !!pref?.hidden },
    });
  }

  if (path === "/api/prefs" && method === "POST") {
    const { username } = await auth(req, env);
    const body = await readJson(req);
    await env.DB.prepare("INSERT INTO prefs (username, hidden) VALUES (?, ?) ON CONFLICT(username) DO UPDATE SET hidden = excluded.hidden")
      .bind(username, body.hidden ? 1 : 0).run();
    lbCache.clear();
    return json({ ok: true, hidden: !!body.hidden });
  }

  if (path === "/api/account" && method === "DELETE") {
    const { username } = await auth(req, env);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM data WHERE username = ?").bind(username),
      env.DB.prepare("DELETE FROM daily WHERE username = ?").bind(username),
      env.DB.prepare("DELETE FROM prefs WHERE username = ?").bind(username),
      env.DB.prepare("DELETE FROM tokens WHERE username = ?").bind(username),
      env.DB.prepare("DELETE FROM users WHERE username = ?").bind(username),
    ]);
    lbCache.clear();
    return json({ ok: true });
  }

  return fail(404, "Không tìm thấy.");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url.pathname); }
      catch (e) {
        if (e instanceof Response) return e;
        console.error(e);
        return fail(500, "Lỗi máy chủ.");
      }
    }
    return env.ASSETS.fetch(req);
  },
};
