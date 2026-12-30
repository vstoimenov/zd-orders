// Client logins (stage 2): the owner creates a client with shops; a one-time link sets the password; the client sees only those shops.
import { subscriptionView } from './plans.js';
import { randomBytes, scrypt as scryptCb, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { verifySession, COOKIE } from './auth.js';
import { OFFER_MONTHS } from './offer.js';

const scrypt = promisify(scryptCb);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WEEK = 7 * 24 * 3600;
const INVITE_DAYS = 7;
const MAX_FAILED = 10;
const LOCK_MINUTES = 15;
const MIN_PASSWORD = 8;
const sha = (v) => createHash('sha256').update(String(v)).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const base = () => (process.env.PUBLIC_BASE_URL || 'https://app.ordyx.eu').replace(/\/$/, '');
const iso = (d) => (d ? new Date(d).toISOString() : null);

/* ---- passwords (scrypt N=2^16, r=8, p=1, per-user salt; the cost is stored with the hash) ---- */
const SCRYPT_N = 65536;
const params = (N) => ({ N, r: 8, p: 1, maxmem: 256 * N * 8 });
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(String(password), salt, 64, params(SCRYPT_N));
  return `s2$${SCRYPT_N}$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function passwordOk(password, stored) {
  const [v, n, salt, key] = String(stored || '').split('$');
  const N = Number(n);
  if (v !== 's2' || !Number.isInteger(N) || N < 16384 || N > 1048576 || !salt || !key) return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(String(password ?? ''), Buffer.from(salt, 'base64'), want.length, params(N));
  return timingSafeEqual(got, want);
}
const DUMMY = hashPassword('not a real password'); // unknown emails cost the same time as real ones

/* ---- sessions: c.<user>.<version>.<exp>.<hmac> (the owner's token stays <exp>.<hmac>) ---- */
const sign = (secret, v) => createHmac('sha256', secret).update(v).digest('hex');
export function clientSession(secret, user, nowSec = now()) {
  const body = `c.${user.id}.${user.session_version}.${nowSec + WEEK}`;
  return `${body}.${sign(secret, body)}`;
}
function readClientToken(secret, token, nowSec = now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 5 || parts[0] !== 'c' || !secret) return null;
  const [, id, ver, exp, sig] = parts;
  if (!UUID.test(id) || !/^\d+$/.test(ver) || !/^\d+$/.test(exp) || Number(exp) < nowSec) return null;
  const want = Buffer.from(sign(secret, `c.${id}.${ver}.${exp}`)), got = Buffer.from(String(sig));
  return want.length === got.length && timingSafeEqual(want, got) ? { id, version: Number(ver) } : null;
}
function readCookie(req) {
  const hit = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return hit ? hit.slice(COOKIE.length + 1) : '';
}

/**
 * Who is asking: { owner: true } (the platform owner's password login) | { owner: false, id, email, name, shopIds } | null.
 * A client counts only while active and while the session version matches (a new password or stopped access ends old sessions).
 * An account marked is_owner is the owner too (logged in with its email) — its session stays an account one, so it can be ended.
 */
export async function adminUser(req, q) {
  const token = readCookie(req);
  const secret = process.env.ADMIN_SECRET;
  if (verifySession(secret, token)) return { owner: true };
  const t = readClientToken(secret, token);
  if (!t) return null;
  const [u] = await q(`select id, email, name, active, session_version, plan, free_until, is_owner from zd.users where id = $1::uuid`, [t.id]);
  if (!u || !u.active || u.session_version !== t.version) return null;
  if (u.is_owner) return { owner: true, id: u.id, email: u.email, name: u.name, sessionVersion: u.session_version };
  const shops = await q(`select shop_id from zd.user_shops where user_id = $1::uuid order by shop_id`, [u.id]);
  return { owner: false, id: u.id, email: u.email, name: u.name, shopIds: shops.map((s) => s.shop_id), plan: u.plan, freeUntil: iso(u.free_until), sessionVersion: u.session_version };
}

const RENEW_BELOW = 3 * 24 * 3600;
/**
 * An account's session used in its last 3 days gets a fresh week — the phone's home-screen app would otherwise ask for the password
 * weekly. Not the owner's password token: it has no version, so a renewed copy could never be ended short of a new ADMIN_SECRET.
 */
export function renewedSession(req, user, nowSec = now()) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || user.sessionVersion == null) return null;
  const exp = Number(readCookie(req).split('.')[3]);
  if (!exp || exp - nowSec > RENEW_BELOW) return null;
  return clientSession(secret, { id: user.id, session_version: user.sessionVersion }, nowSec);
}

/* ---- the owner's client list ---- */
function cleanEmail(v) {
  const e = String(v ?? '').trim().toLowerCase();
  if (!EMAIL.test(e) || e.length > 160) throw new Error('Невалиден имейл');
  return e;
}
async function checkShops(q, shopIds) {
  const ids = [...new Set((Array.isArray(shopIds) ? shopIds : []).map(String))];
  if (ids.some((id) => !UUID.test(id))) throw new Error('Невалиден магазин');
  if (!ids.length) return [];
  const found = await q(`select id from zd.shops where id = any($1::uuid[])`, [ids]);
  if (found.length !== ids.length) throw new Error('Невалиден магазин');
  return ids;
}
/** The owner's shop choice for a client. A shop the client added (by_client) is not in the owner's list and stays theirs. */
async function setShops(q, userId, ids) {
  await q(`delete from zd.user_shops us using zd.shops s where us.shop_id = s.id and us.user_id = $1::uuid and not s.by_client and not (us.shop_id = any($2::uuid[]))`, [userId, ids]);
  if (ids.length) await q(`insert into zd.user_shops (user_id, shop_id) select $1::uuid, unnest($2::uuid[]) on conflict do nothing`, [userId, ids]);
}

/** A fresh one-time link (7 days) for this client; an earlier link stops working. */
export async function newInvite(q, userId) {
  if (!UUID.test(String(userId || ''))) throw new Error('Няма такъв клиент');
  const token = randomBytes(32).toString('base64url');
  // a new link also ends the current sessions (a reset after a lost or leaked password)
  const [u] = await q(`update zd.users set invite_hash = $2, invite_expires_at = now() + interval '${INVITE_DAYS} days', session_version = session_version + 1
     where id = $1::uuid returning id`, [userId, sha(token)]);
  if (!u) throw new Error('Няма такъв клиент');
  return { token, link: `${base()}/admin/?invite=${token}` };
}

export async function createClient(q, { email, name = '', shopIds = [] }) {
  const e = cleanEmail(email);
  const n = String(name ?? '').trim().slice(0, 80);
  const ids = await checkShops(q, shopIds);
  const [dup] = await q(`select 1 from zd.users where lower(email) = $1`, [e]);
  if (dup) throw new Error('Клиент с този имейл вече има');
  const [u] = await q(`insert into zd.users (email, name) values ($1, $2) returning id`, [e, n]);
  await setShops(q, u.id, ids);
  return { id: u.id, ...(await newInvite(q, u.id)) };
}

/** name, shops, active (stopping access ends the client's sessions at once). */
export async function updateClient(q, id, { name, shopIds, active } = {}) {
  if (!UUID.test(String(id || ''))) throw new Error('Няма такъв клиент');
  const [u] = await q(`select id, active from zd.users where id = $1::uuid`, [id]);
  if (!u) throw new Error('Няма такъв клиент');
  if (name !== undefined) await q(`update zd.users set name = $2 where id = $1::uuid`, [id, String(name ?? '').trim().slice(0, 80)]);
  if (shopIds !== undefined) await setShops(q, id, await checkShops(q, shopIds));
  if (active !== undefined && Boolean(active) !== u.active) {
    await q(`update zd.users set active = $2, session_version = session_version + 1, failed_logins = 0, locked_until = null where id = $1::uuid`, [id, Boolean(active)]);
  }
  return { ok: true };
}

/**
 * How alive a client's shop is, for the owner: when orders last came in (as a word, never a number, a sum or a buyer) and what is connected.
 * Anything more is the client's own business and must not be added here.
 */
const ACTIVITY = `case when l.at is null then 'none' when l.at > now() - interval '1 day' then 'day' when l.at > now() - interval '7 days' then 'week'
  when l.at > now() - interval '30 days' then 'month' else 'quiet' end`;

export async function listClients(q) {
  const rows = await q(
    `select u.id, u.email, u.name, u.active, u.password_hash is not null as has_password, u.created_at, u.last_login_at, u.plan, u.free_until, u.source,
       u.sub_plan, u.sub_billing, u.sub_price, u.sub_regular, u.sub_launch, u.sub_chosen_at, u.sub_trial_until, u.sub_paid_at, u.sub_locked_until, u.sub_founder,
       u.invite_expires_at > now() as invite_open,
       coalesce((select array_agg(s.shop_id order by s.shop_id) from zd.user_shops s where s.user_id = u.id), '{}') as shop_ids,
       coalesce((select json_agg(json_build_object('id', sh.id, 'name', sh.name, 'domain', sh.domain) order by sh.created_at)
                 from zd.user_shops s join zd.shops sh on sh.id = s.shop_id where s.user_id = u.id and not sh.approved), '[]') as pending,
       coalesce((select json_agg(json_build_object('id', sh.id, 'name', sh.name, 'domain', sh.domain, 'approved', sh.approved, 'byClient', sh.by_client,
                   'activity', ${ACTIVITY},
                   'connected', coalesce((select json_agg(i.provider order by i.provider) from zd.integrations i where i.shop_id = sh.id and i.secret_enc is not null), '[]')) order by sh.created_at)
                 from zd.user_shops s join zd.shops sh on sh.id = s.shop_id
                 left join lateral (select max(o.created_at) as at from zd.orders o where o.shop_id = sh.id) l on true where s.user_id = u.id), '[]') as shops
     from zd.users u order by u.created_at desc`,
  );
  return rows.map((r) => ({
    id: r.id, email: r.email, name: r.name, active: r.active, hasPassword: r.has_password, inviteOpen: Boolean(r.invite_open), shopIds: r.shop_ids,
    pendingShops: typeof r.pending === 'string' ? JSON.parse(r.pending) : r.pending,
    shops: typeof r.shops === 'string' ? JSON.parse(r.shops) : r.shops,
    createdAt: new Date(r.created_at).toISOString(), lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
    plan: r.plan, freeUntil: iso(r.free_until), source: r.source, subscription: subscriptionView(r),
  }));
}

/* ---- the client's side ---- */
async function byInvite(q, token) {
  if (!/^[A-Za-z0-9_-]{40,}$/.test(String(token || ''))) return null;
  const [u] = await q(`select id, email, name, active from zd.users where invite_hash = $1 and invite_expires_at > now()`, [sha(token)]);
  return u && u.active ? u : null;
}
export async function inviteInfo(q, token) {
  const u = await byInvite(q, token);
  return u ? { email: u.email, name: u.name } : null;
}
/** Sets the password once per link; earlier sessions end. */
export async function acceptInvite(q, token, password) {
  if (String(password ?? '').length < MIN_PASSWORD) throw new Error(`Паролата трябва да е поне ${MIN_PASSWORD} знака`);
  if (String(password).length > 200) throw new Error('Паролата е твърде дълга');
  const u = await byInvite(q, token);
  if (!u) throw new Error('Линкът е изтекъл или вече е използван — поискайте нов');
  const hash = await hashPassword(password);
  const [r] = await q(
    `update zd.users set password_hash = $2, invite_hash = null, invite_expires_at = null, session_version = session_version + 1,
       failed_logins = 0, locked_until = null, last_login_at = now()
     where id = $1::uuid and invite_hash = $3 returning id, session_version`, [u.id, hash, sha(token)],
  );
  if (!r) throw new Error('Линкът е изтекъл или вече е използван — поискайте нов');
  return r;
}

export const LOGIN_FAILED = `Грешен имейл или парола. След ${MAX_FAILED} грешни опита входът спира за ${LOCK_MINUTES} минути.`;

/**
 * Email + password → the user (for the session) or null — the same null for an unknown email, a wrong password and a locked
 * account. Every attempt is counted before the password is checked (atomically), so parallel guesses cannot pass the limit.
 */
export async function loginClient(q, email, password) {
  let e;
  try { e = cleanEmail(email); } catch { await DUMMY; return null; }
  const [u] = await q(
    `update zd.users set failed_logins = failed_logins + 1
     where lower(email) = $1 and active and password_hash is not null and (locked_until is null or locked_until <= now())
     returning id, password_hash, session_version, failed_logins, is_owner`, [e]);
  // unknown, stopped or locked: same time, same answer — a locked account checks no guess at all (else the lock tells when one is right)
  if (!u) { await passwordOk(password, await DUMMY); return null; }
  if (u.failed_logins > MAX_FAILED) {
    await q(`update zd.users set locked_until = now() + interval '${LOCK_MINUTES} minutes', failed_logins = 0 where id = $1::uuid`, [u.id]);
    return null;
  }
  if (!(await passwordOk(password, u.password_hash))) {
    if (u.failed_logins >= MAX_FAILED) await q(`update zd.users set locked_until = now() + interval '${LOCK_MINUTES} minutes', failed_logins = 0 where id = $1::uuid`, [u.id]);
    return null;
  }
  await q(`update zd.users set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1::uuid`, [u.id]);
  return { id: u.id, session_version: u.session_version, isOwner: u.is_owner };
}

/** The owner's own email account (is_owner), active — the phone fills its email in, so the owner's password works with it too. */
export async function ownerAccount(q, email) {
  let e;
  try { e = cleanEmail(email); } catch { return null; }
  const [u] = await q(`select id, session_version from zd.users where lower(email) = $1 and active and is_owner`, [e]);
  return u || null;
}

/* ---- self-registration through the owner's link (/admin/?signup=<code>): the code can be renewed or switched off ---- */
export async function getSignup(q) {
  const [r] = await q(`select value from zd.settings where key = 'signup'`);
  const v = r ? (typeof r.value === 'string' ? JSON.parse(r.value) : r.value) : null;
  return v?.code ? { code: v.code, link: `${base()}/admin/?signup=${v.code}`, createdAt: v.at || null } : null;
}
export async function newSignupLink(q) {
  const code = randomBytes(18).toString('base64url');
  await q(`insert into zd.settings (key, value) values ('signup', jsonb_build_object('code', $1::text, 'at', now()))
           on conflict (key) do update set value = excluded.value`, [code]);
  return getSignup(q);
}
export async function signupOff(q) { await q(`delete from zd.settings where key = 'signup'`); }
export async function signupCodeOk(q, code) {
  const s = await getSignup(q);
  if (!s || typeof code !== 'string') return false;
  const a = Buffer.from(sha(code)), b = Buffer.from(sha(s.code));
  return timingSafeEqual(a, b);
}

/**
 * A client registering themselves: no shops yet (they add one; the owner approves it before its checkout counts).
 * offer → the event offer: the unlimited plan, free for OFFER_MONTHS from now (database time).
 */
export async function registerClient(q, { name, email, password }, { offer = false } = {}) {
  const n = String(name ?? '').trim().slice(0, 80);
  if (!n) throw new Error('Въведете име');
  const e = cleanEmail(email);
  if (String(password ?? '').length < MIN_PASSWORD) throw new Error(`Паролата трябва да е поне ${MIN_PASSWORD} знака`);
  if (String(password).length > 200) throw new Error('Паролата е твърде дълга');
  const DUP = 'Този имейл вече е регистриран — влезте с него или пишете на платформата за нов линк';
  const [dup] = await q(`select 1 from zd.users where lower(email) = $1`, [e]);
  if (dup) throw new Error(DUP);
  const hash = await hashPassword(password);
  const [u] = await (offer
    ? q(`insert into zd.users (email, name, password_hash, last_login_at, plan, free_until, source)
               values ($1, $2, $3, now(), 'unlimited', now() + make_interval(months => $4), 'offer') returning id, session_version`, [e, n, hash, OFFER_MONTHS])
    : q(`insert into zd.users (email, name, password_hash, last_login_at) values ($1, $2, $3, now()) returning id, session_version`, [e, n, hash]))
    .catch((err) => { throw err?.code === '23505' ? new Error(DUP) : err; }); // the same email registered a moment earlier
  return { ...u, email: e, name: n };
}
