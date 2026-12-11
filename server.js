// OsMike Meetings — meetings.osmike.com
// Video meetings, two media paths (MEETINGS_MEDIA=sfu|mesh, per room ?media=): the LiveKit SFU on relay 114
// (livekit.osmike.com, no participant ceiling; the server mints a short-lived token per join) or the WebRTC mesh
// (peer-to-peer, good for 2-6). Either way the same-origin /ws socket carries presence, recording and the meeting's
// lifecycle; only the audio/video goes through LiveKit. Self-hosted STUN/TURN (coturn on 114) for strict networks. Sign in with an OsMike Account (OAuth 2.0 code + PKCE against account.osmike.com, server-side session,
// identity from /oauth/userinfo — account issues no id_token). People without an account join a room link by typing
// their name.
//
// Every meeting is recorded and transcribed (everyone sees this before joining and in the room): each browser
// records its own microphone and streams it over the signaling socket; when the meeting ends (everyone left, or the
// host ends it) the audio is transcribed and summarised on OsMike's own GPU (lib/pipeline.js). The transcript and
// summary are visible ONLY to the host and the signed-in people who were in the meeting (others get 404).
import express from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Store, canSee, digest, rid } from './lib/store.js';
import { processMeeting, whisper, qwenJson } from './lib/pipeline.js';
import { createAgent } from './lib/agent.js';

export function createApp(env = process.env, deps = {}) {
  const cfg = {
    PORT: env.PORT || 8095,
    ISSUER: env.ISSUER || 'https://account.osmike.com',
    CLIENT_ID: env.CLIENT_ID || 'meetings-web',
    CALENDAR_URL: env.CALENDAR_URL || 'http://mikeos-events:8000',
    TURN_HOST: env.TURN_HOST || 'meetings.osmike.com',
    TURN_PORT: env.TURN_PORT || '3478',
    TURN_SECRET: env.TURN_SECRET || '',
    DATA_DIR: env.DATA_DIR || '/data',
    STT_URL: (env.STT_URL || 'http://172.18.0.1:21600').replace(/\/$/, ''),
    LLM_URL: (env.LLM_URL || 'https://gpu.osmike.com').replace(/\/$/, ''),
    LLM_MODEL: env.LLM_MODEL || 'huihui_ai/qwen3-abliterated:8b-v2',
    GPU_TOKEN: env.GPU_OSMIKE_TOKEN || '',
    END_GRACE_MS: +(env.END_GRACE_MS || 45_000),
    RESUME_MS: +(env.RESUME_MS ?? 30_000),    // a dropped socket keeps its place this long (network blip, proxy reload)
    // Recording watchdog: someone in the meeting whose audio has not arrived for this long is told to restart their recorder.
    NO_AUDIO_MS: +(env.NO_AUDIO_MS || 20_000),
    REC_CHECK_MS: +(env.REC_CHECK_MS || 5_000),
    PUBLIC_HOST: env.PUBLIC_HOST || 'meetings.osmike.com',
    SECURE: env.INSECURE_COOKIES !== '1',
    LIVEKIT_URL: (env.LIVEKIT_URL || '').replace(/\/$/, ''),
    LIVEKIT_API_KEY: env.LIVEKIT_API_KEY || '',
    LIVEKIT_API_SECRET: env.LIVEKIT_API_SECRET || '',
    MEDIA: env.MEETINGS_MEDIA === 'sfu' ? 'sfu' : 'mesh',   // default for new rooms; the way back is MEETINGS_MEDIA=mesh
    LK_TOKEN_TTL_S: +(env.LK_TOKEN_TTL_S || 600),
  };
  cfg.SFU_READY = !!(cfg.LIVEKIT_URL && cfg.LIVEKIT_API_KEY && cfg.LIVEKIT_API_SECRET);
  cfg.LIVEKIT_HTTP = cfg.LIVEKIT_URL.replace(/^ws/, 'http');
  const store = deps.store || new Store(cfg.DATA_DIR);
  const fetchImpl = deps.fetch || fetch;
  const log = deps.log || ((...a) => console.log(new Date().toISOString(), ...a));

  // ---------- game characters' meeting minutes (juliasmac ID2/D4, Mike 2026-11-30): a game character (an AI player's
  // own account) may meet other game characters 5 minutes a day and people 120 minutes a day. The numbers live in the
  // internal osmike-game-limits service. Only accounts on its list are ever checked; people never cause a call.
  const GL = { url: (env.GAME_LIMITS_URL || 'http://game-limits:8790').replace(/\/+$/, ''), key: env.GAME_LIMITS_KEY || '', ids: new Set(), at: 0 };
  async function glCall(method, path, body) {
    try {
      const r = await fetchImpl(GL.url + path, { method, headers: { 'Content-Type': 'application/json', 'X-Limits-Key': GL.key },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(4000) });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    } catch { return { status: 0, data: {} }; }
  }
  async function gameIds() {
    if (!GL.key || Date.now() - GL.at < 300_000) return GL.ids;
    const r = await glCall('GET', '/v1/accounts');
    if (r.status === 200) { GL.ids = new Set(r.data.accounts || []); GL.at = Date.now(); } else GL.at = Date.now() - 240_000;
    return GL.ids;
  }
  if (GL.key) { gameIds(); const t = setInterval(() => { gameIds(); }, 300_000); t.unref?.(); }
  // At the end of a meeting: each game character's minutes, as AI-only (no person and no guest there) or with people.
  async function countGameMinutes(m) {
    const ids = await gameIds();
    if (!ids.size) return;
    const human = m.participants.some((p) => !p.sub || !ids.has(String(p.sub).toLowerCase()));
    for (const p of m.participants) {
      if (!p.sub || !ids.has(String(p.sub).toLowerCase())) continue;
      const min = Math.max(1, Math.ceil(((p.left_at || m.ended_at) - p.joined_at) / 60000));
      const action = human ? 'meetings.with_human_minutes' : 'meetings.ai_minutes';
      const r = await glCall('POST', '/v1/take', { identity: String(p.sub).toLowerCase(), action, units: min });
      if (r.status === 429 && r.data.limit > r.data.used) {        // over: record what was left, so the next join is refused
        await glCall('POST', '/v1/take', { identity: String(p.sub).toLowerCase(), action, units: r.data.limit - r.data.used });
      }
      log('meeting', m.id, 'game minutes', action, min, r.status);
    }
  }
  // Before a game character joins: refused when the minutes that apply are used up (fails closed for game characters).
  async function gameJoinRefusal(ws, roomId) {
    const sub = String(ws.user?.sub || '').toLowerCase();
    if (!GL.key || !sub || !(await gameIds()).has(sub)) return null;
    const live = liveRooms.get(roomId);
    const ids = GL.ids;
    const human = !!live && [...live.peers.values()].some((o) => !o.user?.sub || !ids.has(String(o.user.sub).toLowerCase()));
    const action = human ? 'meetings.with_human_minutes' : 'meetings.ai_minutes';
    const r = await glCall('GET', '/v1/usage?identity=' + encodeURIComponent(sub));
    if (r.status !== 200) return 'The game\'s limits check cannot be reached; try again later.';
    const u = (r.data.usage || {})[action];
    if (u && u.used >= u.limit) return human ? 'A game character may spend ' + u.limit + ' minutes a day in meetings with people. Used up for today.'
      : 'Game characters may meet each other ' + u.limit + ' minutes a day. Used up for today.';
    return null;
  }
  const SID = cfg.SECURE ? '__Host-meetings-sid' : 'meetings-sid';
  const PRE = cfg.SECURE ? '__Host-meetings-pre' : 'meetings-pre';
  const cookieOpts = { httpOnly: true, secure: cfg.SECURE, sameSite: 'lax', path: '/' };

  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use(cookieParser());
  app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin'); next(); });

  const b64url = (buf) => buf.toString('base64url');
  const sidOf = (req) => req.cookies?.[SID];
  const sessionOf = (req) => store.getSession(sidOf(req));
  const callback = () => `https://${cfg.PUBLIC_HOST}/auth/callback`;
  const safeNext = (v) => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.includes('\\') && !v.startsWith('/auth/') && v.length < 1000 && !/[\x00-\x1f]/.test(v)) ? v : '/';

  // ================= silent single sign-on (OIDC prompt=none) =================
  // Signed in at another OsMike site -> signed in here without a click. A real browser page view with no
  // session asks the account once per 10 min (sso_tried); no account session -> error=login_required ->
  // the same page, signed out (guests join as before). sso_off = signed out here, stays out until Sign in.
  const SSO_TRIED = 'sso_tried', SSO_OFF = 'sso_off', SSO_SILENT = ['login_required', 'interaction_required', 'consent_required', 'account_selection_required'];
  const SSO_SKIP = /^\/(auth|api|static|healthz|ws|favicon|robots\.txt|\.well-known)(\/|$|\.)/;
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.get('sec-fetch-mode') !== 'navigate' || (req.get('sec-fetch-dest') || 'document') !== 'document') return next();
    if (/prefetch/i.test((req.get('sec-purpose') || '') + (req.get('purpose') || '')) || !(req.get('accept') || '').includes('text/html')) return next();
    if (req.cookies?.[SSO_TRIED] || req.cookies?.[SSO_OFF] || req.query.sso === '0' || SSO_SKIP.test(req.path) || sessionOf(req)) return next();
    res.cookie(SSO_TRIED, '1', { ...cookieOpts, maxAge: 600_000 });
    res.set('Cache-Control', 'no-store').redirect(302, `/auth/login?prompt=none&next=${encodeURIComponent(req.originalUrl)}`);
  });

  // ================= login (state bound to the browser that started it, single use, 10 min) =================
  const flows = new Map(); // digest(state) -> { pre: digest(pre-cookie), verifier, next, exp }
  app.get('/auth/login', (req, res) => {
    for (const [k, f] of flows) if (f.exp < Date.now()) flows.delete(k);
    if (flows.size > 5000) return res.status(429).send('Too many sign-ins right now. Try again in a few minutes.');
    const pre = req.cookies?.[PRE] || b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(24));
    flows.set(digest(state), { pre: digest(pre), verifier, next: safeNext(req.query.next), exp: Date.now() + 600_000 });
    res.cookie(PRE, pre, { ...cookieOpts, maxAge: 600_000 });
    const u = new URL(`${cfg.ISSUER}/oauth/authorize`);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: cfg.CLIENT_ID, redirect_uri: callback(), scope: 'openid profile email',
      state, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
    if (req.query.prompt === 'none') u.searchParams.set('prompt', 'none');
    res.redirect(u.toString());
  });

  const page = (title, body, code = 200) => (res) => res.status(code).type('html').send(`<!doctype html><html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · OsMike Meetings</title>${THEME_JS}<link rel="stylesheet" href="/static/tokens.css"><link rel="stylesheet" href="/static/theme.css"><link rel="stylesheet" href="/static/base.css"><link rel="stylesheet" href="/static/meetings.css"></head><body><header class="top"><a class="brand" href="/"><span class="mark" aria-hidden="true"></span><span class="wordmark">Meetings</span></a></header><main id="main" class="wrap"><div class="card auth"><h1>${title}</h1>${body}</div></main></body></html>`);

  app.get('/auth/callback', async (req, res) => {
    const { code, state, error } = req.query;
    const f = flows.get(digest(String(state || '')));
    const pre = req.cookies?.[PRE];
    if (SSO_SILENT.includes(String(error || ''))) { // prompt=none, no account session: back to the page, signed out
      if (f) flows.delete(digest(String(state)));
      const to = (f && f.next) || '/';
      return res.redirect(303, req.cookies?.[SSO_TRIED] ? to : to + (to.includes('?') ? '&' : '?') + 'sso=0');
    }
    if (!f || f.exp < Date.now() || !pre || !crypto.timingSafeEqual(Buffer.from(f.pre), Buffer.from(digest(pre)))) {
      return page('Sign in again', '<p>This sign-in link has expired or was started in another browser.</p><p><a class="btn primary" href="/auth/login">Sign in</a></p>', 400)(res);
    }
    flows.delete(digest(String(state)));
    if (error || !code) return page('Sign-in cancelled', '<p>You can try again.</p><p><a class="btn primary" href="/auth/login">Sign in</a></p>', 400)(res);
    try {
      const r = await fetchImpl(`${cfg.ISSUER}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code), code_verifier: f.verifier, client_id: cfg.CLIENT_ID, redirect_uri: callback() }) });
      if (!r.ok) throw new Error(`token ${r.status}`);
      const tok = await r.json();
      const ui = await fetchImpl(`${cfg.ISSUER}/oauth/userinfo`, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' } });
      if (!ui.ok) throw new Error(`userinfo ${ui.status}`);
      const info = await ui.json();
      if (!info.sub || !info.email) throw new Error('no sub/email');
      const old = sidOf(req); if (old) store.dropSession(old);
      const sid = b64url(crypto.randomBytes(32));
      const now = Date.now();
      store.putSession(sid, { user: { sub: String(info.sub), email: String(info.email).toLowerCase(), name: String(info.name || info.preferred_username || info.email).slice(0, 120) },
        csrf: b64url(crypto.randomBytes(18)), access_token: tok.access_token, refresh_token: tok.refresh_token || null,
        token_expires: now + (+tok.expires_in || 3600) * 1000, created: now, expires: now + 30 * 86400_000 });
      res.clearCookie(PRE, cookieOpts); res.clearCookie(SSO_OFF, cookieOpts); res.clearCookie(SSO_TRIED, cookieOpts);
      res.cookie(SID, sid, { ...cookieOpts, maxAge: 30 * 86400_000 });
      res.redirect(f.next || '/');
    } catch (e) {
      log('sign-in failed', e.message);
      page('Sign-in failed', '<p>Your OsMike Account did not accept the sign-in. Please try again.</p><p><a class="btn primary" href="/auth/login">Sign in</a></p>', 502)(res);
    }
  });

  const csrfOk = (req, s) => s && typeof req.get('x-csrf') === 'string' && req.get('x-csrf') === s.csrf;
  app.post('/auth/logout', (req, res) => {
    const s = sessionOf(req);
    if (s && !csrfOk(req, s)) return res.status(403).json({ error: 'csrf' });
    store.dropSession(sidOf(req)); res.clearCookie(SID, cookieOpts);
    res.cookie(SSO_OFF, '1', { ...cookieOpts, maxAge: 180 * 86400_000 }); res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => {
    const s = sessionOf(req);
    res.set('Cache-Control', 'no-store');
    res.json(s ? { authenticated: true, user: { name: s.user.name, email: s.user.email }, csrf: s.csrf } : { authenticated: false });
  });

  async function tokenOf(s) {
    if (!s) return null;
    if (s.token_expires > Date.now() + 60_000) return s.access_token;
    if (!s.refresh_token) return null;
    try {
      const r = await fetchImpl(`${cfg.ISSUER}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: cfg.CLIENT_ID }) });
      if (!r.ok) return null;
      const t = await r.json();
      s.access_token = t.access_token || s.access_token;
      if (t.refresh_token) s.refresh_token = t.refresh_token;
      s.token_expires = Date.now() + (+t.expires_in || 3600) * 1000;
      store.saveSessions();
      return s.access_token;
    } catch { return null; }
  }
  // Signed-in API calls; changes need the session's CSRF header (a cross-site page cannot set it).
  const auth = (req, res, next) => {
    const s = sessionOf(req);
    if (!s) return res.status(401).json({ error: 'not_signed_in' });
    if (req.method !== 'GET' && !csrfOk(req, s)) return res.status(403).json({ error: 'csrf' });
    req.s = s; next();
  };

  // ================= ICE =================
  function iceServers() {
    const list = [{ urls: `stun:${cfg.TURN_HOST}:${cfg.TURN_PORT}` }];
    if (cfg.TURN_SECRET) {
      const username = `${Math.floor(Date.now() / 1000) + 3600}:meetings-${rid(8)}`; // one per browser: coturn's user-quota counts per username
      const credential = crypto.createHmac('sha1', cfg.TURN_SECRET).update(username).digest('base64');
      list.push({ urls: `turn:${cfg.TURN_HOST}:${cfg.TURN_PORT}?transport=udp`, username, credential });
      list.push({ urls: `turn:${cfg.TURN_HOST}:${cfg.TURN_PORT}?transport=tcp`, username, credential });
    }
    return list;
  }
  app.get('/api/ice', (req, res) => res.json({ iceServers: iceServers() }));

  // ================= LiveKit (SFU) =================
  // Access token = HS256 JWT signed with the API secret. identity = the socket's peerId (so the server can remove that
  // exact person), name = the name the server already decided (account name or the guest's typed name), room = the
  // meeting id (a token for one meeting never opens the next meeting in the same room).
  const jwt = (claims) => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(claims)}`;
    return `${body}.${crypto.createHmac('sha256', cfg.LIVEKIT_API_SECRET).update(body).digest('base64url')}`;
  };
  function lkToken(room, identity, name, ttl = cfg.LK_TOKEN_TTL_S) {
    const now = Math.floor(Date.now() / 1000);
    return jwt({ iss: cfg.LIVEKIT_API_KEY, sub: identity, name, nbf: now - 10, exp: now + ttl, jti: identity + '-' + rid(6),
      video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false, canUpdateOwnMetadata: false } });
  }
  async function lkCall(method, body) {      // best effort: the /ws socket stays the authority on who is in the meeting
    if (!cfg.SFU_READY) return null;
    const now = Math.floor(Date.now() / 1000);
    const tok = jwt({ iss: cfg.LIVEKIT_API_KEY, sub: 'meetings-server', nbf: now - 10, exp: now + 60, video: { room: body.room, roomAdmin: true, roomCreate: true } });
    try {
      const r = await fetchImpl(`${cfg.LIVEKIT_HTTP}/twirp/livekit.RoomService/${method}`, { method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      let json = null; try { json = await r.json(); } catch { /* no body */ }
      if (!r.ok) log('livekit', method, r.status, json?.msg || '');
      return { status: r.status, ok: r.ok, json };
    } catch (e) { log('livekit', method, e.message); return null; }
  }
  const lkAdmin = async (method, body) => (await lkCall(method, body))?.status ?? null;
  // Screen sharing: the host can stop someone else's share. The SFU stops forwarding it at once (MutePublishedTrack on
  // that person's screen-share video + tab audio, found with GetParticipant) and their browser is told to stop sharing.
  const SCREEN_SOURCES = new Set(['SCREEN_SHARE', 'SCREEN_SHARE_AUDIO', 3, 4]);
  async function muteScreens(room, identity) {
    const p = await lkCall('GetParticipant', { room, identity });
    let n = 0;
    for (const t of (p?.json?.tracks || [])) {
      if (!SCREEN_SOURCES.has(t.source) || t.muted) continue;
      const r = await lkCall('MutePublishedTrack', { room, identity, track_sid: t.sid, muted: true });
      if (r?.ok) n++;
    }
    return n;
  }
  const sfuInfo = (live, ws) => ({ url: cfg.LIVEKIT_URL, token: lkToken(live.meetingId, ws.peerId, ws.name) });

  // ================= rooms + calendar =================
  const newRoomId = () => rid(10);
  const joinUrl = (roomId) => `https://${cfg.PUBLIC_HOST}/r/${roomId}`;
  const toIso = (s) => { const ms = Date.parse(s || ''); return Number.isFinite(ms) ? new Date(ms).toISOString() : null; };

  app.post('/api/rooms', auth, (req, res) => {
    const roomId = newRoomId();
    store.putRoom(roomId, { host_sub: req.s.user.sub, host_name: req.s.user.name, created: Date.now(), title: String(req.body?.title || '').slice(0, 200) || null });
    res.json({ room_id: roomId, join_url: joinUrl(roomId) });
  });

  async function calendarEvents(tok) {
    const r = await fetchImpl(`${cfg.CALENDAR_URL}/api/events`, { headers: { Authorization: `Bearer ${tok}` } });
    if (!r.ok) throw new Error(`events list ${r.status}`);
    const data = await r.json();
    return Array.isArray(data) ? data : (data.events || data.items || []);
  }
  async function listUpcoming(tok, includePast) {
    const now = Date.now(), out = [];
    for (const ev of await calendarEvents(tok)) {
      if (ev?.type !== 'calendar') continue;
      const p = ev.payload || {};
      if (!p.room_id) continue;
      const startMs = Date.parse(p.start || ev.ts || '');
      if (!includePast && Number.isFinite(startMs) && startMs < now - 3600_000) continue;
      out.push({ id: ev.id, title: p.title || 'Meeting', start: p.start || ev.ts, end: p.end || null, room_id: p.room_id, join_url: p.join_url });
    }
    return out.sort((a, b) => (Date.parse(a.start) || 0) - (Date.parse(b.start) || 0));
  }

  app.post('/api/meetings', auth, async (req, res) => {
    const tok = await tokenOf(req.s);
    const title = String(req.body?.title || '').trim().slice(0, 200) || 'Meeting';
    const startIso = toIso(String(req.body?.start || ''));
    const endIso = req.body?.end ? toIso(String(req.body.end)) : null;
    if (!startIso) return res.status(400).json({ error: 'bad_start' });
    if (!tok) return res.status(401).json({ error: 'not_signed_in' });
    const roomId = newRoomId();
    store.putRoom(roomId, { host_sub: req.s.user.sub, host_name: req.s.user.name, created: Date.now(), title });
    const payload = { title, start: startIso, room_id: roomId, join_url: joinUrl(roomId), description: '', ...(endIso ? { end: endIso } : {}) };
    try {
      const r = await fetchImpl(`${cfg.CALENDAR_URL}/api/events`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: 'meetings', type: 'calendar', ts: startIso, agent: 'meetings-web', payload }) });
      if (!r.ok) return res.status(502).json({ error: 'calendar_write_failed', status: r.status });
      const found = (await listUpcoming(tok, true)).find((m) => m.room_id === roomId);   // never trust a 200
      if (!found) return res.status(502).json({ error: 'calendar_not_persisted' });
      res.json({ saved: true, meeting: found });
    } catch (e) { log('schedule', e.message); res.status(502).json({ error: 'calendar_unreachable' }); }
  });

  app.get('/api/meetings', auth, async (req, res) => {
    const tok = await tokenOf(req.s);
    try { res.json({ meetings: tok ? await listUpcoming(tok, false) : [] }); }
    catch (e) { log('list', e.message); res.status(502).json({ error: 'calendar_unreachable' }); }
  });

  app.get('/api/room/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return res.status(404).json({ error: 'not_found' });
    const live = liveRooms.get(id), r = store.room(id);
    res.json({ recorded: true, title: r?.title || null, host_name: r?.host_name || null, in_call: live ? live.peers.size : 0,
      media: live ? live.media : cfg.SFU_READY ? cfg.MEDIA : 'mesh' });
  });

  // ================= past meetings (host + signed-in participants only; everyone else: 404) =================
  const people = (m) => [...new Map((m.participants || []).map((p) => [p.sub || `g:${p.name}`, { name: p.name, guest: !p.sub }])).values()];
  const brief = (m, sub) => ({
    id: m.id, room: m.room, title: m.title || 'Meeting', started_at: m.started_at, ended_at: m.ended_at || null,
    duration_s: m.ended_at ? Math.round((m.ended_at - m.started_at) / 1000) : null, status: m.status, stage: m.stage || null,
    live_state: m.status === 'live' ? liveState(m) : null, progress: m.status === 'processing' && m.progress ? { ...m.progress } : null,
    people: people(m), language: m.language || null, is_host: m.host_sub === sub, has_summary: !!m.summary, lines: (m.transcript || []).length,
    url: `https://${cfg.PUBLIC_HOST}/m/${m.id}`,
  });
  const full = (m, sub) => ({
    ...brief(m, sub), host_name: m.host_name || null, error: m.status === 'failed' ? (m.error || 'failed') : null,
    participants: (m.participants || []).map((p) => ({ name: p.name, guest: !p.sub, joined_at: p.joined_at, left_at: p.left_at || null })),
    transcript: (m.transcript || []).map((l) => ({ at: l.at, end: l.end, speaker: l.speaker, text: l.text })), summary: m.summary || null,
    chat: (m.chat || []).map((c) => ({ at: c.at, name: c.name, text: c.text, agent: !!c.agent, system: !!c.system })),
    calendar: m.calendar ? { title: m.calendar.title, url: `https://calendar.osmike.com/e/${m.calendar.id}`, crm_url: m.calendar.crm_company ? `https://crm.osmike.com/c/${m.calendar.crm_company}` : null } : null,
  });
  // 'running' = people are still in it; 'ending' = everyone has left, the meeting closes after END_GRACE_MS and is then
  // transcribed. The page shows "Transcribing…" for both ending and queued/processing (never "No speech" before done).
  const liveState = (m) => { const live = liveRooms.get(m.room); return live && live.meetingId === m.id && live.peers.size ? 'running' : 'ending'; };
  const visible = (sub, withLive) => store.allMeetings().filter((m) => (withLive || m.status !== 'live') && m.status !== 'discarded' && canSee(m, sub)).sort((a, b) => b.started_at - a.started_at);
  const search = (list, q) => { q = String(q || '').trim().toLowerCase(); if (!q) return list;
    return list.filter((m) => (m.title || '').toLowerCase().includes(q) || (m.transcript || []).some((l) => l.text.toLowerCase().includes(q)) || people(m).some((p) => p.name.toLowerCase().includes(q))); };

  app.get('/api/past', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ meetings: search(visible(req.s.user.sub, true), req.query.q).slice(0, 200).map((m) => brief(m, req.s.user.sub)) });
  });
  app.get('/api/past/:id', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const m = store.meeting(req.params.id);
    if (!m || m.status === 'discarded' || !canSee(m, req.s.user.sub)) return res.status(404).json({ error: 'not_found' });
    res.json(full(m, req.s.user.sub));
  });
  app.delete('/api/past/:id', auth, (req, res) => {
    const m = store.meeting(req.params.id);
    if (!m || !canSee(m, req.s.user.sub)) return res.status(404).json({ error: 'not_found' });
    if (m.host_sub !== req.s.user.sub) return res.status(403).json({ error: 'only_the_host_can_delete' });
    if (m.status === 'live') return res.status(409).json({ error: 'still_running' });
    store.deleteMeeting(m.id); res.json({ deleted: true });
  });

  // Agents: the account token of the agent's own person (osmike-runs gets it for the agent) -> that person's meetings.
  const tokCache = new Map();
  async function personOfBearer(req) {
    const h = req.get('authorization') || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok) return null;
    const k = digest(tok), hit = tokCache.get(k);
    if (hit && hit.exp > Date.now()) return hit.sub;
    const r = await fetchImpl(`${cfg.ISSUER}/oauth/userinfo`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' } }).catch(() => null);
    if (!r || !r.ok) return null;
    const info = await r.json().catch(() => ({}));
    if (!info.sub) return null;
    if (tokCache.size > 2000) tokCache.clear();
    tokCache.set(k, { sub: String(info.sub), exp: Date.now() + 300_000 });
    return String(info.sub);
  }
  app.get('/api/agent/meetings', async (req, res) => {
    const sub = await personOfBearer(req);
    if (!sub) return res.status(401).json({ error: 'bad_token' });
    const lim = Math.max(1, Math.min(100, +req.query.limit || 20));
    res.json({ meetings: search(visible(sub), req.query.q).slice(0, lim).map((m) => brief(m, sub)) });
  });
  app.get('/api/agent/meetings/:id', async (req, res) => {
    const sub = await personOfBearer(req);
    if (!sub) return res.status(401).json({ error: 'bad_token' });
    const m = store.meeting(req.params.id);
    if (!m || m.status === 'discarded' || !canSee(m, sub)) return res.status(404).json({ error: 'not_found' });
    res.json(full(m, sub));
  });

  // ================= the OsMike apps (2026-11-27) =================
  // The native apps (no web views) sign in with the person's own OsMike account token. To join a meeting the app's own
  // meeting client opens the same /ws socket as the browser; POST /api/app/session (Bearer = the person's token; an
  // agent's token, which carries `act`, is refused) gives it a normal session to present as the session cookie, so the
  // person joins signed in: host rights, their name on the transcript, the meeting in their previous meetings.
  const claimsOf = (tok) => { try { return JSON.parse(Buffer.from(String(tok).split('.')[1] || '', 'base64url').toString()); } catch { return {}; } };
  const personToken = (req) => { const h = req.get('authorization') || ''; const t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    return t && !claimsOf(t).act ? t : ''; };
  async function personInfo(tok) {
    const r = await fetchImpl(`${cfg.ISSUER}/oauth/userinfo`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' } }).catch(() => null);
    if (!r || !r.ok) return null;
    const info = await r.json().catch(() => ({}));
    return info.sub && info.email ? info : null;
  }
  const appSessions = new Map();   // sub -> [sid, …] (each app keeps at most 5 live sessions)
  app.post('/api/app/session', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const tok = personToken(req);
    if (!tok) return res.status(401).json({ error: 'person_token_required' });
    const info = await personInfo(tok);
    if (!info) return res.status(401).json({ error: 'bad_token' });
    const sub = String(info.sub), sid = b64url(crypto.randomBytes(32)), now = Date.now();
    const exp = Number(claimsOf(tok).exp) * 1000;
    store.putSession(sid, { user: { sub, email: String(info.email).toLowerCase(), name: String(info.name || info.preferred_username || info.email).slice(0, 120) },
      csrf: b64url(crypto.randomBytes(18)), access_token: tok, refresh_token: null,
      token_expires: Number.isFinite(exp) && exp > now ? exp : now + 600_000, created: now, expires: now + 12 * 3600_000, via: 'app' });
    const list = (appSessions.get(sub) || []).concat(sid);
    while (list.length > 5) store.dropSession(list.shift());
    appSessions.set(sub, list);
    res.json({ cookie: SID, session: sid, expires_in: 12 * 3600, ws: `wss://${cfg.PUBLIC_HOST}/ws`, user: { name: store.getSession(sid).user.name } });
  });
  // A new room for a call started from another OsMike app (OsMike Chat "Video call", 2026-11-27): the person is the
  // host (person token only, never an agent's); the app sends the link to the chat and opens it in OsMike Meetings.
  app.post('/api/app/rooms', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const tok = personToken(req);
    const info = tok && await personInfo(tok);
    if (!info) return res.status(401).json({ error: 'person_token_required' });
    const roomId = newRoomId();
    store.putRoom(roomId, { host_sub: String(info.sub), host_name: String(info.name || info.preferred_username || info.email).slice(0, 120),
      created: Date.now(), title: String(req.body?.title || '').slice(0, 200) || null, via: 'app' });
    res.json({ room_id: roomId, join_url: joinUrl(roomId) });
  });
  // Delete a previous meeting from the app: the host only (a person token, never an agent's).
  app.delete('/api/app/meetings/:id', async (req, res) => {
    const tok = personToken(req);
    const info = tok && await personInfo(tok);
    if (!info) return res.status(401).json({ error: 'person_token_required' });
    const m = store.meeting(req.params.id);
    if (!m || m.status === 'discarded' || !canSee(m, String(info.sub))) return res.status(404).json({ error: 'not_found' });
    if (m.host_sub !== String(info.sub)) return res.status(403).json({ error: 'only_the_host_can_delete' });
    if (m.status === 'live') return res.status(409).json({ error: 'still_running' });
    store.deleteMeeting(m.id); res.json({ deleted: true });
  });

  // Meeting links open the OsMike Meetings app when it is installed (2026-11-27, Mike's test: Join opened the browser).
  // iOS universal links: Associated Domains applinks:meetings.osmike.com in com.osmike.meetings (team U8B998R2YD).
  // Android App Links: com.osmike.meetings signed by Google Play (app-signing key) or by our upload key (internal installs).
  const AASA = { applinks: { apps: [], details: [{ appIDs: ['U8B998R2YD.com.osmike.meetings'], appID: 'U8B998R2YD.com.osmike.meetings',
    paths: ['/r/*'], components: [{ '/': '/r/*', comment: 'a meeting room' }] }] } };
  const ASSETLINKS = [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app',
    package_name: 'com.osmike.meetings', sha256_cert_fingerprints: [
      'F5:22:DC:1F:C8:62:2C:A2:83:F7:76:CC:CA:52:ED:7B:26:A3:18:B9:56:71:F7:7F:26:1D:FB:EE:B9:FB:6C:93',   // Play app signing
      '78:35:B4:2E:ED:11:39:9B:17:8B:67:99:F6:B5:75:59:79:27:1E:C2:7A:9B:FA:26:F9:9E:39:B9:93:7A:EE:72'] } }];  // upload key
  app.get('/.well-known/apple-app-site-association', (req, res) => { res.type('application/json'); res.send(JSON.stringify(AASA)); });
  app.get('/.well-known/assetlinks.json', (req, res) => { res.type('application/json'); res.send(JSON.stringify(ASSETLINKS)); });

  app.get('/healthz', (req, res) => res.json({ ok: true, queue: queue.length, busy: !!working, live: liveRooms.size,
    media: cfg.SFU_READY ? cfg.MEDIA : 'mesh', sfu: cfg.SFU_READY, agent: agent.info().mode }));
  // MEETAGENT: the media sidecar reports what it heard / said (internal network + key only; via Caddy = 404)
  app.post('/internal/agent/event', (req, res) => agent.onEvent(req, res));
  app.get('/internal/agent/allowed', (req, res) => agent.onAllowed(req, res));
  app.post('/internal/agent/room', (req, res) => agent.onStartRoom(req, res, newRoomId, joinUrl));

  // ================= pages =================
  const STATIC = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
  app.use('/static', express.static(path.join(STATIC, 'static'), { maxAge: '1h' }));
  const index = (res, code = 200) => res.status(code).set('Cache-Control', 'no-store').sendFile('index.html', { root: STATIC });
  app.get('/m/:id', (req, res) => {
    const s = sessionOf(req);
    if (!s) return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
    const m = store.meeting(req.params.id);
    if (!m || m.status === 'discarded' || !canSee(m, s.user.sub)) return index(res, 404);
    index(res);
  });
  app.get(['/', '/r/:id', '/past'], (req, res) => index(res));
  app.use((req, res) => (req.path.startsWith('/api/') ? res.status(404).json({ error: 'not_found' }) : index(res, 404)));

  // ================= live meetings: signaling + recording =================
  const liveRooms = new Map(); // roomId -> { peers: Map<peerId, ws>, meetingId, endTimer, media: 'sfu'|'mesh' }
  const saveTimers = new Map();
  const saveSoon = (m) => { if (saveTimers.has(m.id)) return; saveTimers.set(m.id, setTimeout(() => { saveTimers.delete(m.id); store.saveMeeting(m); }, 5000)); };
  const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* gone */ } };
  const MAX_SEG_BYTES = 300 * 1024 * 1024, MAX_MEETING_MS = 5 * 3600_000;
  // MEETAGENT: chat + the OsMike Support agent as a participant (lib/agent.js; MEETAGENT=off|preview|on, off = inert)
  const agent = deps.agent || createAgent({ cfg, env, store, log, fetchImpl, liveRooms, lkToken, send, saveSoon });

  function startMeeting(roomId) {
    const r = store.room(roomId);
    const m = { id: rid(16), room: roomId, title: r?.title || null, started_at: Date.now(), ended_at: null, status: 'live', recorded: true,
      host_sub: r?.host_sub || null, host_name: r?.host_name || null, participants: [], segments: [], transcript: [], summary: null };
    store.saveMeeting(m);
    log('meeting start', m.id, 'room', roomId);
    return m;
  }

  function closeRec(ws) {
    if (ws.rec) { try { ws.rec.stream.end(); } catch { /* */ } ws.rec = null; }
  }
  function openRec(ws, m, seg) {
    fs.mkdirSync(store.audioDir(m.id), { recursive: true, mode: 0o700 });
    ws.rec = { seg, meeting: m, stream: fs.createWriteStream(path.join(store.audioDir(m.id), `${seg.id}.webm`), { flags: 'a', mode: 0o600 }) };
    ws.lastAudioAt = Date.now(); ws.noRec = false;
  }

  // dropped = the socket closed without a Leave (network blip, proxy reload, dead connection): the person keeps their
  // place for RESUME_MS and can come back with the resume key from their welcome (same peer id, same SFU identity).
  function leave(ws, dropped) {
    const roomId = ws.roomId;           // the Leave button clears ws.roomId right after this: the end timer must not read it later
    const live = liveRooms.get(roomId);
    const wasRec = !!ws.rec;
    closeRec(ws);
    if (!live || live.peers.get(ws.peerId) !== ws) return;
    live.peers.delete(ws.peerId);
    log('meeting', live.meetingId, dropped ? 'socket dropped' : 'left', ws.peerId, ws.name, wasRec ? '' : '(was not recording)');
    if (dropped && cfg.RESUME_MS > 0) {
      const pid = ws.peerId;
      clearTimeout(live.away.get(pid)?.timer);
      live.away.set(pid, { key: ws.resumeKey, name: ws.name, user: ws.user, timer: setTimeout(() => { if (live.away.delete(pid)) gone(live, pid); }, cfg.RESUME_MS) });
    } else gone(live, ws.peerId);
    if (live.peers.size === 0) {
      clearTimeout(live.endTimer);
      live.endTimer = setTimeout(() => endMeeting(roomId, 'everyone left'), cfg.END_GRACE_MS);
    }
  }
  function gone(live, pid) {
    const m = store.meeting(live.meetingId);
    const p = m?.participants.find((x) => x.pid === pid && !x.left_at);
    if (p) { p.left_at = Date.now(); saveSoon(m); }
    for (const [, o] of live.peers) send(o, { type: 'peer-left', id: pid });
    if (live.media === 'sfu') lkAdmin('RemoveParticipant', { room: live.meetingId, identity: pid });   // no ghost left in the SFU
  }

  function endMeeting(roomId, why) {
    const live = liveRooms.get(roomId);
    if (!live) return;
    clearTimeout(live.endTimer);
    for (const [, a] of live.away) clearTimeout(a.timer);
    liveRooms.delete(roomId);
    agent.onEnd(live);
    for (const [, o] of live.peers) { send(o, { type: 'ended', by: why }); closeRec(o); o.roomId = null; try { o.close(); } catch { /* */ } }
    if (live.media === 'sfu') lkAdmin('DeleteRoom', { room: live.meetingId });   // everyone out of the SFU too
    const m = store.meeting(live.meetingId);
    if (!m) return;
    finish(m, why);
  }

  function finish(m, why) {
    clearTimeout(saveTimers.get(m.id)); saveTimers.delete(m.id);
    m.ended_at = m.ended_at || Date.now();
    for (const p of m.participants) if (!p.left_at) p.left_at = m.ended_at;
    m.end_reason = why;
    if (GL.key) countGameMinutes(m).catch(() => {});        // ID2/D4: game characters only
    const anyAccount = m.participants.some((p) => p.sub);
    const audio = m.segments.some((s) => s.bytes > 2000);
    if (!anyAccount) {                 // nobody who could ever see it: keep nothing
      log('meeting', m.id, 'had no signed-in person: discarded');
      store.deleteMeeting(m.id); return;
    }
    if (!m.host_sub) { const first = m.participants.find((p) => p.sub); m.host_sub = first.sub; m.host_name = first.name; }
    m.status = audio ? 'queued' : 'done';
    if (!audio) m.summary = null;
    store.saveMeeting(m);
    log('meeting end', m.id, why, audio ? 'queued' : 'no audio');
    if (audio) enqueue(m.id);
  }

  function attach(server) {
    const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 * 1024 });
    wss.on('connection', (ws, req) => {
      const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x.length === 2).map(([k, v]) => [k, decodeURIComponent(v)]));
      const s = store.getSession(cookies[SID]);
      ws.user = s ? s.user : null;
      ws.peerId = rid(12); ws.roomId = null; ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return audioIn(ws, raw);
        let msg; try { msg = JSON.parse(raw.toString().slice(0, 200_000)); } catch { return; }
        if (msg.type === 'join') {
          // people and guests: exactly as before (synchronous; the game list is a cached set refreshed in the background)
          if (!GL.key || !ws.user?.sub || !GL.ids.has(String(ws.user.sub).toLowerCase())) return join(ws, msg);
          return void gameJoinRefusal(ws, String(msg.room || '')).then((why) => (why ? send(ws, { type: 'error', error: 'game_limit', message: why }) : join(ws, msg)));
        }
        if (msg.type === 'signal') {
          const t = liveRooms.get(ws.roomId)?.peers.get(String(msg.to || ''));
          if (t) send(t, { type: 'signal', from: ws.peerId, name: ws.name, data: msg.data });
          return;
        }
        if (msg.type === 'media-token') {        // SFU: a fresh token to reconnect (only for someone in the meeting)
          const live = liveRooms.get(ws.roomId);
          if (live && live.media === 'sfu' && live.peers.get(ws.peerId) === ws) send(ws, { type: 'media-token', ...sfuInfo(live, ws) });
          return;
        }
        if (msg.type === 'rec-start') return recStart(ws, msg);
        if (msg.type === 'rec-resume') return recResume(ws, msg);
        if (msg.type === 'rec-stop') return closeRec(ws);
        if (msg.type === 'rec-none') {      // this browser cannot record (no microphone / no MediaRecorder): stop asking it to
          if (!ws.noRec) log('meeting', liveRooms.get(ws.roomId)?.meetingId, 'cannot record', ws.peerId, ws.name, String(msg.why || '').slice(0, 60));
          ws.noRec = true; closeRec(ws); return;
        }
        if (msg.type === 'end-meeting') {
          const live = liveRooms.get(ws.roomId), m = live && store.meeting(live.meetingId);
          if (m && ws.user && m.host_sub === ws.user.sub) endMeeting(ws.roomId, `ended by ${ws.user.name}`);
          else send(ws, { type: 'error', error: 'only_the_host_can_end' });
          return;
        }
        if (msg.type === 'chat' || msg.type === 'agent') {
          const live = liveRooms.get(ws.roomId);
          if (!live || live.peers.get(ws.peerId) !== ws) return;
          if (msg.type === 'chat') return agent.onChat(live, ws, msg.text);
          return void agent.onControl(live, ws, msg).catch((e) => log('agent control', e.message));
        }
        if (msg.type === 'share') return shareState(ws, msg);
        if (msg.type === 'stop-share') return stopShare(ws, msg).catch((e) => log('stop-share', e.message));
        if (msg.type === 'leave') { leave(ws); ws.roomId = null; }
      });
      ws.on('close', () => leave(ws, true));
      ws.on('error', () => leave(ws, true));
    });
    setInterval(() => {
      for (const ws of wss.clients) {
        if (ws.isAlive === false) { leave(ws, true); ws.terminate(); continue; }
        ws.isAlive = false; try { ws.ping(); } catch { /* */ }
      }
      for (const [roomId, live] of liveRooms) { const m = store.meeting(live.meetingId); if (m && Date.now() - m.started_at > MAX_MEETING_MS) endMeeting(roomId, 'time limit (5 h)'); }
    }, 30_000).unref();
    setInterval(recWatch, cfg.REC_CHECK_MS).unref();
    return wss;
  }

  function join(ws, msg) {
    const roomId = String(msg.room || '');
    if (!/^[A-Za-z0-9]{1,64}$/.test(roomId) || ws.roomId) return;
    let name;
    if (ws.user) name = ws.user.name;
    else {
      name = String(msg.name || '').replace(/[\x00-\x1f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!name) return send(ws, { type: 'error', error: 'name_required' });
    }
    let live = liveRooms.get(roomId);
    if (msg.resume) {        // coming back after a dropped socket: same place, same peer id; never a new meeting
      if (!live) return send(ws, { type: 'ended', by: '' });
      const pid = String(msg.pid || ''), a = live.away.get(pid);
      const ok = a && typeof msg.resume === 'string' && msg.resume.length === a.key.length && crypto.timingSafeEqual(Buffer.from(msg.resume), Buffer.from(a.key))
        && (a.user?.sub || null) === (ws.user?.sub || null);
      if (!ok) return send(ws, { type: 'resume-failed' });
      clearTimeout(a.timer); live.away.delete(pid);
      clearTimeout(live.endTimer); live.endTimer = null;
      ws.peerId = pid; ws.name = a.name; ws.roomId = roomId; ws.resumeKey = a.key; ws.joinedAt = Date.now();
      live.peers.set(pid, ws);
      log('meeting', live.meetingId, 'resumed', pid, ws.name);
      const m = store.meeting(live.meetingId);
      send(ws, { type: 'welcome', resumed: true, self: pid, peers: [...live.peers.entries()].filter(([id]) => id !== pid).map(([id, o]) => ({ id, name: o.name })), name: ws.name,
        meeting: m.id, recorded: true, resume: ws.resumeKey, is_host: !!(ws.user && m.host_sub === ws.user.sub), host_name: m.host_name, media: live.media,
        ...(live.media === 'sfu' ? { sfu: sfuInfo(live, ws) } : {}), ...agent.welcome(live, ws) });
      return;
    }
    ws.name = name; ws.roomId = roomId; ws.resumeKey = b64url(crypto.randomBytes(18)); ws.joinedAt = Date.now();
    if (!live) {     // the first person decides the media path for the whole meeting: never sfu and mesh in one room
      const want = msg.media === 'mesh' || msg.media === 'sfu' ? msg.media : cfg.MEDIA;
      live = { peers: new Map(), away: new Map(), meetingId: startMeeting(roomId).id, endTimer: null, media: want === 'sfu' && cfg.SFU_READY ? 'sfu' : 'mesh' };
      liveRooms.set(roomId, live);
    }
    clearTimeout(live.endTimer); live.endTimer = null;
    const m = store.meeting(live.meetingId);
    if (ws.user && !m.host_sub && !store.room(roomId)?.host_sub) { /* first signed-in person hosts an unregistered room */ m.host_sub = ws.user.sub; m.host_name = ws.user.name; }
    m.participants.push({ pid: ws.peerId, name, sub: ws.user?.sub || null, email: ws.user?.email || null, joined_at: Date.now(), left_at: null });
    store.saveMeeting(m);
    send(ws, { type: 'welcome', self: ws.peerId, peers: [...live.peers.entries()].map(([id, o]) => ({ id, name: o.name })), name, meeting: m.id, recorded: true, resume: ws.resumeKey,
      is_host: !!(ws.user && m.host_sub === ws.user.sub), host_name: m.host_name, media: live.media, ...(live.media === 'sfu' ? { sfu: sfuInfo(live, ws) } : {}),
      ...agent.welcome(live, ws) });
    for (const [, o] of live.peers) send(o, { type: 'peer-joined', id: ws.peerId, name });
    live.peers.set(ws.peerId, ws);
    log('meeting', m.id, 'joined', ws.peerId, name, ws.user ? 'signed in' : 'guest', live.media);
    agent.onJoined(live, ws);
  }

  // ---------- screen sharing (SFU rooms; everyone may share, guests too). The picture and tab audio go through LiveKit
  // only: they are never recorded or transcribed (each browser records only its own microphone, as before).
  const SHARE_KINDS = ['browser', 'window', 'monitor'];
  function shareState(ws, msg) {         // the browser says it started/stopped sharing: for the log and for the host's Stop
    const live = liveRooms.get(ws.roomId);
    if (!live || live.peers.get(ws.peerId) !== ws) return;
    const kind = msg.on ? (SHARE_KINDS.includes(msg.kind) ? msg.kind : 'screen') : null;
    if (kind !== (ws.sharing || null)) log('meeting', live.meetingId, kind ? `share started (${kind}${msg.audio ? ' + tab audio' : ''})` : `share stopped${msg.why ? ` (${String(msg.why).slice(0, 40)})` : ''}`, ws.peerId, ws.name);
    ws.sharing = kind;
  }
  async function stopShare(ws, msg) {
    const live = liveRooms.get(ws.roomId), m = live && store.meeting(live.meetingId);
    if (!m || live.peers.get(ws.peerId) !== ws) return;
    const target = String(msg.target || '');
    const reply = (o) => send(ws, { type: 'stop-share-result', target, ...o });
    if (!(ws.user && m.host_sub === ws.user.sub)) return reply({ ok: false, error: 'only_the_host_can_stop_shares' });
    if (live.media !== 'sfu') return reply({ ok: false, error: 'not_sfu' });
    const t = live.peers.get(target);
    if (!t || target === ws.peerId) return reply({ ok: false, error: 'not_in_meeting' });
    send(t, { type: 'share-stopped', by: ws.name });          // their browser stops the capture and unpublishes
    const muted = await muteScreens(live.meetingId, target);  // and the SFU stops forwarding it right away
    log('meeting', live.meetingId, 'share of', target, t.name, 'stopped by the host', ws.name, `(${muted} track${muted === 1 ? '' : 's'} muted in the SFU)`);
    t.sharing = null;
    reply({ ok: true, muted, name: t.name });
  }

  function recStart(ws, msg) {
    const live = liveRooms.get(ws.roomId); if (!live) return;
    const m = store.meeting(live.meetingId); if (!m) return;
    if (!live.peers.get(ws.peerId) || live.peers.get(ws.peerId) !== ws) return;
    closeRec(ws);
    const seg = { id: rid(12), pid: ws.peerId, name: ws.name, sub: ws.user?.sub || null, started_at: Date.now(), bytes: 0, mime: String(msg.mime || 'audio/webm').slice(0, 60) };
    m.segments.push(seg);
    openRec(ws, m, seg);
    saveSoon(m);
    const n = m.segments.filter((x) => x.pid === ws.peerId).length;
    if (n > 1 || msg.why) log('meeting', m.id, 'recording', n > 1 ? `restarted (segment ${n})` : 'started', ws.peerId, ws.name, String(msg.why || '').slice(0, 60));
    send(ws, { type: 'rec-ok', seg: seg.id });
  }
  // Back after a dropped socket: the browser kept recording into the same file and sends what it buffered meanwhile.
  function recResume(ws, msg) {
    const live = liveRooms.get(ws.roomId), m = live && store.meeting(live.meetingId);
    const seg = m && live.peers.get(ws.peerId) === ws && m.segments.find((x) => x.id === String(msg.seg || '') && x.pid === ws.peerId);
    if (!seg) { closeRec(ws); return send(ws, { type: 'rec-restart', why: 'unknown segment' }); }
    closeRec(ws); openRec(ws, m, seg);
    send(ws, { type: 'rec-ok', seg: seg.id, resumed: true });
  }
  function audioIn(ws, buf) {
    const r = ws.rec;
    if (!r || r.meeting.status !== 'live' || r.seg.bytes + buf.length > MAX_SEG_BYTES) return;
    r.stream.write(buf); r.seg.bytes += buf.length; ws.lastAudioAt = Date.now(); saveSoon(r.meeting);
  }
  // Someone is in the meeting but their audio is not arriving (recorder died, the microphone was swapped, a tab in the
  // background): ask that browser to restart its recorder, at most once per NO_AUDIO_MS, and log it. Silence (muted)
  // still arrives as audio, so a muted person is never asked.
  function recWatch() {
    const now = Date.now();
    for (const [, live] of liveRooms) {
      for (const [, ws] of live.peers) {
        if (ws.noRec || now - (ws.joinedAt || now) < cfg.NO_AUDIO_MS) continue;
        const since = ws.rec ? now - (ws.lastAudioAt || 0) : now - Math.max(ws.joinedAt || 0, ws.recAskedAt || 0);
        if (since < cfg.NO_AUDIO_MS || now - (ws.recAskedAt || 0) < cfg.NO_AUDIO_MS) continue;
        ws.recAskedAt = now;
        log('meeting', live.meetingId, 'no audio for', Math.round(since / 1000), 's from', ws.peerId, ws.name, ws.rec ? '' : '(no recording open)', '-> asking to restart');
        send(ws, { type: 'rec-restart', why: 'no audio' });
      }
    }
  }

  // ================= after the meeting: one job at a time =================
  const queue = []; let working = null;
  const stt = deps.stt || ((file, lang) => whisper(file, lang, { url: cfg.STT_URL, token: cfg.GPU_TOKEN, fetchImpl }));
  const llm = deps.llm || ((messages) => qwenJson(messages, { url: cfg.LLM_URL, token: cfg.GPU_TOKEN, model: cfg.LLM_MODEL, fetchImpl }));
  function enqueue(id) { if (!queue.includes(id) && working !== id) queue.push(id); setImmediate(pump); }
  async function linkCalendar(m) {    // best effort: the calendar event (and CRM customer) that carries this room
    if (m.calendar !== undefined) return;
    m.calendar = null;
    const subs = [m.host_sub, ...m.participants.map((p) => p.sub)].filter(Boolean);
    for (const sub of [...new Set(subs)]) {
      const tok = await tokenOf(store.latestSessionFor(sub)).catch(() => null);
      if (!tok) continue;
      try {
        const ev = (await calendarEvents(tok)).find((e) => e?.type === 'calendar' && e.payload?.room_id === m.room);
        if (ev) { m.calendar = { id: ev.id, title: ev.payload.title || null, crm_company: ev.payload.crm_company || null, of: sub }; if (!m.title && ev.payload.title) m.title = ev.payload.title; return; }
      } catch { /* next person */ }
    }
  }
  async function pump() {
    if (working || !queue.length) return;
    const id = queue.shift(); working = id;
    const m = store.meeting(id);
    try {
      if (m) {
        await linkCalendar(m).catch(() => {});
        await processMeeting(store, m, { stt, llm, log });
        log('meeting', id, 'transcribed', m.transcript.length, 'lines', m.language);
      }
    } catch (e) {
      log('meeting', id, 'processing failed:', e.message);
      if (m && store.meeting(id)) {
        m.attempts = (m.attempts || 0) + 1; m.error = String(e.message).slice(0, 300);
        m.status = m.attempts >= 3 ? 'failed' : 'queued'; m.stage = null; store.saveMeeting(m);
        if (m.status === 'queued') setTimeout(() => enqueue(id), (deps.retryMs ?? 5 * 60_000)).unref?.();
      }
    } finally { working = null; setImmediate(pump); }
  }
  function recover() {     // after a restart: meetings that were live are over; unfinished jobs run again
    for (const m of store.allMeetings()) {
      if (m.status === 'live') finish(m, 'server restarted');
      else if (m.status === 'queued' || m.status === 'processing') enqueue(m.id);
    }
  }
  setInterval(() => store.pruneSessions(), 3600_000).unref();

  return { app, attach, store, recover, endMeeting, liveRooms, queue, cfg, idle: () => !working && !queue.length };
}

const THEME_JS = `<script>(function(){var p="system";try{p=localStorage.getItem("osmike-appearance")||"system"}catch(e){}if(["system","light","dark"].indexOf(p)<0)p="system";var m=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)");var r=p==="system"?(m&&m.matches?"dark":"light"):p;var h=document.documentElement;h.setAttribute("data-theme",r);h.style.colorScheme=r;})();</script>`;

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const { app, attach, recover, cfg, store } = createApp();
  const server = http.createServer(app);
  attach(server);
  recover();
  server.listen(cfg.PORT, () => console.log(`mikeos-meetings on :${cfg.PORT} (data ${cfg.DATA_DIR}, stt ${cfg.STT_URL}, llm ${cfg.LLM_URL}, gpu token ${cfg.GPU_TOKEN ? 'set' : 'MISSING'}, turn ${cfg.TURN_SECRET ? 'on' : 'stun-only'}, media ${cfg.SFU_READY ? cfg.MEDIA : 'mesh (no LiveKit keys)'})`));
  const bye = () => { try { store.flush(); } catch { /* */ } process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
