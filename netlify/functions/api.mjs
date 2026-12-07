// Callbacks Hub API — one Netlify Function, data kept in Netlify Blobs.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import seedData from "../../seed/seed.json" with { type: "json" };
import seedMctn from "../../seed/mctn.json" with { type: "json" };
import seedUsers from "../../seed/users.json" with { type: "json" };

const DAY = 86400000;
const BATCH_SIZE = 20;
const BATCH_TTL = 24 * 3600 * 1000;
const UPGRADE_WAIT_DAYS = 365;
const COOLDOWN_DAYS = 30;       // a customer called by anyone is not suggested again for 30 days
const SESSION_MS = 12 * 3600 * 1000;
const ACTIVATIONS = ["Add a Line Activation", "Ported Activation", "New Activation"];
const UPGRADE = "Device Upgrade";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (msg, status = 400) => json({ error: msg }, status);

function verifyCode(code, stored) {
  const [saltHex, hashHex] = stored.split(":");
  const k = crypto.scryptSync(String(code), Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(hashHex, "hex");
  return k.length === expected.length && crypto.timingSafeEqual(k, expected);
}
function hashCode(code) {
  const salt = crypto.randomBytes(16);
  const k = crypto.scryptSync(String(code), salt, 64, { N: 16384, r: 8, p: 1 });
  return salt.toString("hex") + ":" + k.toString("hex");
}
const b64u = (b) => Buffer.from(b).toString("base64url");

export function makeHandler(store, now = () => Date.now()) {
  const get = async (k, d = null) => (await store.get(k, { type: "json" })) ?? d;
  const set = (k, v) => store.setJSON(k, v);

  async function secret() {
    let s = await get("secret");
    if (!s) { s = { v: crypto.randomBytes(32).toString("hex") }; await set("secret", s); }
    return s.v;
  }
  async function sign(payload) {
    const body = b64u(JSON.stringify(payload));
    const sig = crypto.createHmac("sha256", await secret()).update(body).digest("base64url");
    return body + "." + sig;
  }
  async function readToken(tok) {
    if (!tok || !tok.includes(".")) return null;
    const [body, sig] = tok.split(".");
    const good = crypto.createHmac("sha256", await secret()).update(body).digest("base64url");
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > now() ? p : null;
  }

  async function users() {
    let u = await get("users");
    if (!u) { u = seedUsers.map((x) => ({ ...x, active: true, created: new Date(now()).toISOString() })); await set("users", u); }
    return u;
  }
  async function dataset() {
    let ev = await get("events"), pdr = await get("pdr");
    if (!ev) { ev = seedData.events; await set("events", ev); }
    if (!pdr) { pdr = seedData.pdr; await set("pdr", pdr); }
    return { ev, pdr };
  }
  const callsKey = (u) => "calls_" + u;

  // ---------- family lines (MCTN) ----------
  async function mctn() {
    let m = await get("mctn");
    if (!m) { m = seedMctn; await set("mctn", m); }
    return m;
  }
  // A line number below the highest one on file must exist; if it is not in the file it is Non-Spacetel.
  // Nothing is claimed about numbers above the highest one.
  function familyFor(m, ban, ctn) {
    const list = ban && Object.hasOwn(m.bans, ban) ? m.bans[ban] : null;
    if (!list) return { found: false };
    const max = Math.max(0, ...list.map(([, r]) => r));
    const unranked = list.filter(([, r]) => !r).map(([c]) => c);
    const slots = [];
    for (let n = 1; n <= max; n++) slots.push({ line: n, ctns: list.filter(([, r]) => r === n).map(([c]) => c) });
    return { found: true, max, slots, unranked, selfListed: list.some(([c]) => c === ctn) };
  }
  const withFamily = (m, r) => ({ ...r, family: familyFor(m, r.ban, r.ctn) });

  // ---------- suggestion pool ----------
  function buildCustomers(ev, pdr) {
    const byCtn = new Map();
    for (const e of ev) {
      if (!e.ctn || !e.sold) continue;
      let c = byCtn.get(e.ctn);
      if (!c) { c = { latest: null, lastUpgrade: null }; byCtn.set(e.ctn, c); }
      if (!c.latest || e.sold > c.latest.sold) c.latest = e;
      if (e.prod === UPGRADE && (!c.lastUpgrade || e.sold > c.lastUpgrade)) c.lastUpgrade = e.sold;
    }
    return byCtn;
  }
  function decorate(e, lastUpgrade, pdr) {
    const p = pdr[e.inv] || {};
    const isUp = e.prod === UPGRADE;
    const eligible = lastUpgrade ? now() - Date.parse(lastUpgrade) >= UPGRADE_WAIT_DAYS * DAY : true;
    const eligibleOn = lastUpgrade ? new Date(Date.parse(lastUpgrade) + UPGRADE_WAIT_DAYS * DAY).toISOString().slice(0, 10) : null;
    return {
      ctn: e.ctn, ban: e.ban, cust: e.cust, inv: e.inv, prod: e.prod, kind: isUp ? "Upgrade" : "Activation",
      device: e.rel, sold: e.sold, rep: e.rep, store: e.store,
      actFee: !isUp ? (p.af?.[e.ctn] ?? 0) : null,
      upFee: isUp ? (p.uf?.[e.ctn] ?? 0) : null,
      accTotal: p.acc ?? 0, accItems: p.items ?? [],
      upgradeEligible: eligible, upgradeEligibleOn: eligibleOn,
    };
  }
  async function allCalls() {
    const out = [];
    for (const u of await users()) {
      const m = await get(callsKey(u.username), {});
      for (const r of Object.values(m)) out.push(r);
    }
    return out;
  }
  async function generateBatch(user) {
    const { ev, pdr } = await dataset();
    const customers = buildCustomers(ev, pdr);
    const t = now();
    // CTNs unavailable: in someone's live batch, or called recently by anyone
    const blocked = new Set();
    for (const u of await users()) {
      const b = await get("batch_" + u.username);
      if (b && b.expires > t && u.username !== user) b.items.forEach((i) => blocked.add(i.ctn));
    }
    for (const r of await allCalls()) {
      if (r.called !== undefined && t - Date.parse(r.updated) < COOLDOWN_DAYS * DAY) blocked.add(r.ctn);
    }
    const pool = [];
    for (const [ctn, c] of customers) {
      if (blocked.has(ctn)) continue;
      const e = c.latest;
      if (/anonymous/i.test(e.cust)) continue;
      const d = decorate(e, c.lastUpgrade, pdr);
      if (d.kind === "Upgrade" && !d.upgradeEligible) continue; // upgraded <1 year ago: not eligible yet
      pool.push(d);
    }
    // random pick (Fisher-Yates partial) then chronological order
    for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const items = pool.slice(0, BATCH_SIZE).sort((a, b) => (a.sold < b.sold ? -1 : 1));
    const batch = { id: "b" + t.toString(36), user, created: t, expires: t + BATCH_TTL, items, poolSize: pool.length };
    await set("batch_" + user, batch);
    return batch;
  }

  const clean = (r, prev) => {
    const called = !!r.called;
    const answered = called && !!r.answered;
    const interested = answered && !!r.interested;
    const visit = interested && !!r.visit;
    return {
      called, answered, interested, visit,
      visitDate: visit && /^\d{4}-\d{2}-\d{2}$/.test(r.visitDate || "") ? r.visitDate : "",
      notes: String(r.notes || "").slice(0, 600),
      upsell: prev?.upsell || null,
    };
  };

  // ---------- router ----------
  return async function handler(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
    const method = req.method;
    let body = {};
    if (method !== "GET" && method !== "HEAD") { try { body = await req.json(); } catch { body = {}; } }

    try {
      if (path === "login" && method === "POST") {
        const username = String(body.username || "").trim().toLowerCase();
        const att = (await get("att_" + username)) || { n: 0, until: 0 };
        if (att.until > now()) return fail("Too many attempts. Try again in a few minutes.", 429);
        const u = (await users()).find((x) => x.username === username && x.active);
        if (!u || !verifyCode(body.code || "", u.hash)) {
          att.n += 1; if (att.n >= 5) { att.until = now() + 5 * 60000; att.n = 0; }
          await set("att_" + username, att);
          return fail("Username or access code is incorrect.", 401);
        }
        await set("att_" + username, { n: 0, until: 0 });
        const token = await sign({ u: u.username, r: u.role, exp: now() + SESSION_MS });
        return json({ token, user: { username: u.username, name: u.name, role: u.role } });
      }

      const auth = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
      const sess = await readToken(auth);
      if (!sess) return fail("Please sign in again.", 401);
      const me = (await users()).find((x) => x.username === sess.u && x.active);
      if (!me) return fail("This account is no longer active.", 401);
      const admin = me.role === "admin";

      if (path === "me") return json({ user: { username: me.username, name: me.name, role: me.role } });

      if (path === "me/code" && method === "POST") {
        const list = await users();
        const u = list.find((x) => x.username === me.username);
        if (!verifyCode(body.current || "", u.hash)) return fail("Current access code is incorrect.", 403);
        if (String(body.next || "").length < 6) return fail("New access code needs at least 6 characters.");
        u.hash = hashCode(body.next); await set("users", list);
        return json({ ok: true });
      }

      // ----- user endpoints -----
      if (path === "batch" && method === "GET") {
        if (admin) return fail("Admin accounts do not receive callbacks.", 403);
        let b = await get("batch_" + me.username);
        if (!b || b.expires <= now()) b = await generateBatch(me.username);
        const calls = await get(callsKey(me.username), {});
        const fam = await mctn();
        const items = b.items.map((i) => ({ ...withFamily(fam, i), rec: calls[b.id + ":" + i.ctn] || null }));
        return json({ id: b.id, created: b.created, expires: b.expires, serverNow: now(), poolSize: b.poolSize, items });
      }

      if (path === "call" && method === "POST") {
        const b = await get("batch_" + me.username);
        const item = b?.items.find((i) => i.ctn === body.ctn);
        if (!item || b.id !== body.batchId) return fail("This callback is no longer in your list.", 404);
        const calls = await get(callsKey(me.username), {});
        const key = b.id + ":" + item.ctn;
        const prev = calls[key];
        calls[key] = { key, batchId: b.id, user: me.username, ...item, ...clean(body, prev), updated: new Date(now()).toISOString() };
        await set(callsKey(me.username), calls);
        return json({ rec: calls[key] });
      }

      if (path === "history" && method === "GET") {
        const calls = await get(callsKey(me.username), {});
        const list = Object.values(calls).filter((r) => r.called !== undefined).sort((a, b) => (a.updated < b.updated ? 1 : -1));
        const fam = await mctn();
        return json({ items: list.map((r) => withFamily(fam, r)) });
      }

      if (path === "upsell" && method === "POST") {
        const calls = await get(callsKey(me.username), {});
        const r = calls[body.key];
        if (!r) return fail("Record not found.", 404);
        const n = (v) => Math.max(0, Math.min(99, parseInt(v) || 0));
        const amt = (v) => Math.max(0, Math.min(100000, Math.round((parseFloat(v) || 0) * 100) / 100));
        const s = body.upsell || {};
        r.upsell = {
          newActivation: n(s.newActivation), addLine: n(s.addLine), upgrade: n(s.upgrade), accessories: amt(s.accessories),
          note: String(s.note || "").slice(0, 300), at: new Date(now()).toISOString(),
        };
        r.updated = new Date(now()).toISOString();
        await set(callsKey(me.username), calls);
        return json({ rec: withFamily(await mctn(), r) });
      }

      // ----- admin endpoints -----
      if (!admin) return fail("Admin access required.", 403);

      if (path === "admin/users" && method === "GET") {
        const list = await users();
        const t = now(); const out = [];
        for (const u of list) {
          const b = await get("batch_" + u.username);
          const calls = Object.values(await get(callsKey(u.username), {}));
          out.push({ username: u.username, name: u.name, role: u.role, active: u.active,
            liveBatch: !!(b && b.expires > t), batchExpires: b?.expires || null,
            attended: calls.filter((c) => c.called !== undefined).length,
            called: calls.filter((c) => c.called).length, answered: calls.filter((c) => c.answered).length,
            interested: calls.filter((c) => c.interested).length, visits: calls.filter((c) => c.visit).length,
            upsells: calls.filter((c) => c.upsell && (c.upsell.newActivation || c.upsell.addLine || c.upsell.upgrade || c.upsell.accessories)).length });
        }
        return json({ users: out });
      }
      if (path === "admin/users" && method === "POST") {
        const username = String(body.username || "").trim().toLowerCase();
        if (!/^[a-z0-9._-]{3,24}$/.test(username)) return fail("Username: 3-24 letters, numbers, dot, dash or underscore.");
        if (String(body.code || "").length < 6) return fail("Access code needs at least 6 characters.");
        const list = await users();
        if (list.some((u) => u.username === username)) return fail("That username already exists.");
        list.push({ username, name: String(body.name || username).trim().slice(0, 40), role: body.role === "admin" ? "admin" : "user",
          hash: hashCode(body.code), active: true, created: new Date(now()).toISOString() });
        await set("users", list);
        return json({ ok: true });
      }
      if (path === "admin/users/update" && method === "POST") {
        const list = await users();
        const u = list.find((x) => x.username === body.username);
        if (!u) return fail("User not found.", 404);
        if (body.code !== undefined) { if (String(body.code).length < 6) return fail("Access code needs at least 6 characters."); u.hash = hashCode(body.code); }
        if (body.active !== undefined) {
          if (u.username === me.username && !body.active) return fail("You cannot disable your own account.");
          u.active = !!body.active;
        }
        await set("users", list);
        return json({ ok: true });
      }
      if (path === "admin/users/delete" && method === "POST") {
        if (body.username === me.username) return fail("You cannot delete your own account.");
        const list = (await users()).filter((u) => u.username !== body.username);
        await set("users", list);
        return json({ ok: true });
      }
      if (path === "admin/reset-batch" && method === "POST") {
        await store.delete("batch_" + body.username);
        return json({ ok: true });
      }

      if (path === "admin/data" && method === "GET") {
        const { ev, pdr } = await dataset();
        const c = buildCustomers(ev, pdr);
        const dates = ev.map((e) => e.sold).filter(Boolean).sort();
        const months = {};
        for (const e of ev) { const m = (e.sold || "").slice(0, 7); months[m] = (months[m] || 0) + 1; }
        let eligible = 0;
        for (const [, x] of c) {
          const d = decorate(x.latest, x.lastUpgrade, pdr);
          if (!(d.kind === "Upgrade" && !d.upgradeEligible) && !/anonymous/i.test(d.cust)) eligible++;
        }
        const fam = await mctn();
        const mc = { files: fam.meta.files, uploaded: fam.meta.uploaded, bans: Object.keys(fam.bans).length, lines: Object.values(fam.bans).reduce((n, l) => n + new Set(l.map((x) => x[0])).size, 0) };
        return json({ mctn: mc, events: ev.length, customers: c.size, invoices: Object.keys(pdr).length, from: dates[0], to: dates.at(-1), months, eligible });
      }
      if (path === "admin/upload" && method === "POST") {
        const { ev, pdr } = await dataset();
        let added = 0, updated = 0;
        if (Array.isArray(body.events)) {
          const idx = new Map(ev.map((e, i) => [e.inv + "|" + e.ctn + "|" + e.prod, i]));
          for (const e of body.events) {
            if (!e?.inv || !e?.ctn || !e?.sold || ![...ACTIVATIONS, UPGRADE].includes(e.prod)) continue;
            const k = e.inv + "|" + e.ctn + "|" + e.prod;
            const row = { inv: e.inv, prod: e.prod, rel: e.rel || "", cust: e.cust || "", rep: e.rep || "", sold: e.sold, store: e.store || "", ban: e.ban || "", ctn: e.ctn };
            if (idx.has(k)) { ev[idx.get(k)] = row; updated++; } else { idx.set(k, ev.length); ev.push(row); added++; }
          }
          await set("events", ev);
        }
        let inv = 0;
        if (body.pdr && typeof body.pdr === "object") {
          for (const [k, v] of Object.entries(body.pdr)) { pdr[k] = v; inv++; }
          await set("pdr", pdr);
        }
        return json({ added, updated, invoices: inv });
      }

      // A new MCTN upload replaces the previous one: it is a snapshot of the lines as they stand.
      if (path === "admin/upload-mctn" && method === "POST") {
        const bans = Object.create(null);
        let rows = 0;
        for (const [ban, list] of Object.entries(body.bans || {})) {
          if (!/^\d{6,15}$/.test(ban) || !Array.isArray(list)) continue;
          const ok = list.filter((x) => Array.isArray(x) && /^\d{10}$/.test(x[0]) && Number.isInteger(x[1]) && x[1] >= 0 && x[1] <= 30);
          if (ok.length) { bans[ban] = ok.map((x) => [x[0], x[1]]); rows += ok.length; }
        }
        if (!rows) return fail("No usable BAN and CTN rows found. The previous MCTN data is unchanged.");
        await set("mctn", { meta: { files: (body.files || []).map((f) => String(f).slice(0, 120)).slice(0, 12), uploaded: new Date(now()).toISOString() }, bans });
        return json({ bans: Object.keys(bans).length });
      }

      if (path === "admin/calls" && method === "GET") {
        return json({ items: (await allCalls()).sort((a, b) => (a.updated < b.updated ? 1 : -1)) });
      }

      return fail("Not found.", 404);
    } catch (err) {
      console.error(err);
      return fail("Something went wrong on the server.", 500);
    }
  };
}

let real;
export default async (req) => {
  if (!real) real = makeHandler(getStore({ name: "callbacks-hub", consistency: "strong" }));
  return real(req);
};
export const config = { path: "/api/*" };
