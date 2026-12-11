// MEETAGENT: chat + OsMike Support in a meeting. Only an allowed host adds/changes/removes the agent; the sidecar gets a
// LiveKit token for the meeting; heard lines and chat go to the brain; answers land in the chat (and the voice in Talk);
// muted = nothing goes anywhere; the switch off = no chat, no agent; sidecar events need the key and never come via Caddy.
// Needs ffmpeg (run inside the image: docker run --rm mikeos-meetings:test node --test test/).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { createApp } from '../server.js';

const ISSUER = 'https://account.test';
const USERS = { codeA: { tok: 'tokA', sub: 'sub-a', email: 'a@osmike.com', name: 'Anna Andersson' },
  codeB: { tok: 'tokB', sub: 'sub-b', email: 'b@osmike.com', name: 'Bo Berg' } };
const BY_TOK = Object.fromEntries(Object.values(USERS).map((u) => [u.tok, u]));
const LK = { LIVEKIT_URL: 'wss://lk.test', LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: 'secret-for-tests-only-0123456789abcdef' };
const realFetch = fetch;
const lkCalls = [], agentCalls = [];
let brainReply = () => ({ act: false });
async function fakeFetch(url, opts = {}) {
  url = String(url);
  if (url === `${ISSUER}/oauth/token`) {
    const u = USERS[new URLSearchParams(String(opts.body)).get('code')]; if (!u) return new Response('{}', { status: 400 });
    return Response.json({ access_token: u.tok, refresh_token: 'r', expires_in: 3600 });
  }
  if (url === `${ISSUER}/oauth/userinfo`) {
    const u = BY_TOK[(opts.headers?.Authorization || '').replace('Bearer ', '')];
    return u ? Response.json({ sub: u.sub, email: u.email, name: u.name }) : new Response('{}', { status: 401 });
  }
  if (url.startsWith('http://cal.test/')) return Response.json({ events: [] });
  if (url.startsWith('http://side.test/') || url.startsWith('http://brain.test/')) {
    const body = opts.body ? JSON.parse(opts.body) : null;
    agentCalls.push({ url: url.replace(/^http:\/\/[^/]+/, ''), host: new URL(url).host, method: opts.method, key: opts.headers?.['X-Agent-Key'] || opts.headers?.['X-Meet-Key'], body });
    if (url.includes('/internal/meet/turn')) return Response.json(brainReply(body));
    return Response.json({ ok: true });
  }
  if (url.startsWith('https://lk.test/twirp/livekit.RoomService/')) {
    const method = url.split('/').pop(), body = JSON.parse(opts.body);
    lkCalls.push({ method, auth: opts.headers?.Authorization, body });
    if (method === 'GetParticipant') {
      return Response.json({ identity: body.identity, tracks: [
        { sid: 'TR_mic', type: 'AUDIO', source: 'MICROPHONE' }, { sid: 'TR_cam', type: 'VIDEO', source: 'CAMERA' },
        { sid: 'TR_scr', type: 'VIDEO', source: 'SCREEN_SHARE', name: 'screen:browser' }, { sid: 'TR_sa', type: 'AUDIO', source: 'SCREEN_SHARE_AUDIO' }] });
    }
    return Response.json({});
  }
  return realFetch(url, opts);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-agent-'));
const tone = path.join(dir, 'tone.webm');
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'libopus', '-b:a', '32k', tone]);
const logs = [];
const env = { ISSUER, DATA_DIR: dir, INSECURE_COOKIES: '1', END_GRACE_MS: '200', CALENDAR_URL: 'http://cal.test', PUBLIC_HOST: 'meet.test', MEETINGS_MEDIA: 'sfu', ...LK,
  MEETAGENT: 'preview', MEETAGENT_HOSTS: 'a@osmike.com', MEETAGENT_KEY: 'ak', MEETAGENT_SIDECAR: 'http://side.test', MEETAGENT_BRAIN: 'http://brain.test' };
const M = createApp(env, { fetch: fakeFetch, stt: async () => ({ language: 'sv', segments: [] }), llm: async () => ({ overview: '' }), log: (...a) => logs.push(a.join(' ')), retryMs: 10 });
const server = http.createServer(M.app); M.attach(server);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const jar = (h) => (h.getSetCookie?.() || []).map((c) => c.split(';')[0]);
async function login(code) {
  let r = await realFetch(`${base}/auth/login`, { redirect: 'manual' });
  const pre = jar(r.headers).find((c) => c.startsWith('meetings-pre='));
  const state = new URL(r.headers.get('location')).searchParams.get('state');
  r = await realFetch(`${base}/auth/callback?code=${code}&state=${state}`, { redirect: 'manual', headers: { cookie: pre } });
  return { cookie: jar(r.headers).find((c) => c.startsWith('meetings-sid=')) };
}
const wsOpen = (c) => new Promise((res) => { const w = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: c ? { cookie: c.cookie } : {} });
  w.msgs = []; w.on('message', (d, bin) => { if (!bin) w.msgs.push(JSON.parse(d)); }); w.on('open', () => res(w)); });
const waitFor = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timeout'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = async (c, room, name, extra = {}) => { const w = await wsOpen(c); w.send(JSON.stringify({ type: 'join', room, name, ...extra }));
  w.wel = await waitFor(() => w.msgs.find((m) => m.type === 'welcome')); return w; };
const jwtClaims = (tok) => { const [h, p, sig] = tok.split('.');
  assert.equal(sig, crypto.createHmac('sha256', LK.LIVEKIT_API_SECRET).update(`${h}.${p}`).digest('base64url'));
  return JSON.parse(Buffer.from(p, 'base64url')); };


const agentRes = (w, n = 1) => waitFor(() => { const r = w.msgs.filter((m) => m.type === 'agent-result'); return r.length >= n && r[n - 1]; });
const chats = (w) => w.msgs.filter((m) => m.type === 'chat').map((m) => m.msg);
const event = (b, headers = {}) => realFetch(`${base}/internal/agent/event`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Key': 'ak', ...headers }, body: JSON.stringify(b) });

test('allowed host adds the agent; everyone chats; heard + chat lines reach the brain; answers land in the chat', async () => {
  const A = await login('codeA'), B = await login('codeB');
  const host = await join(A, 'agentRoom');
  const bo = await join(B, 'agentRoom');
  const guest = await join(null, 'agentRoom', 'Gustav');
  assert.equal(host.wel.chat_on, true); assert.equal(host.wel.agent_allowed, true);
  assert.equal(bo.wel.chat_on, true); assert.equal(bo.wel.agent_allowed, false);       // not the host
  assert.equal(guest.wel.agent_allowed, false);

  bo.send(JSON.stringify({ type: 'agent', action: 'add', mode: 'talk' }));
  assert.equal((await agentRes(bo)).error, 'not_available');
  guest.send(JSON.stringify({ type: 'agent', action: 'add', mode: 'talk' }));
  assert.equal((await agentRes(guest)).error, 'not_available');
  assert.equal(agentCalls.length, 0);

  host.send(JSON.stringify({ type: 'agent', action: 'add', mode: 'write', tz: 'Europe/Stockholm' }));
  assert.equal((await agentRes(host)).ok, true);
  const join1 = agentCalls.find((c) => c.url === '/rooms');
  assert.equal(join1.key, 'ak'); assert.equal(join1.body.mode, 'write'); assert.equal(join1.body.url, 'wss://lk.test');
  const cl = jwtClaims(join1.body.token);
  assert.equal(cl.video.room, host.wel.meeting); assert.ok(cl.sub.startsWith('osmike-agent-')); assert.equal(cl.name, 'OsMike Support');
  await waitFor(() => guest.msgs.find((m) => m.type === 'agent-state' && m.agent.on && m.agent.mode === 'write'));
  await waitFor(() => chats(bo).find((c) => c.system && /added OsMike Support/.test(c.text)));

  // chat from a guest mentioning the agent -> brain -> answer in everyone's chat
  brainReply = (b) => (b.lines.at(-1).text.includes('@Support') ? { act: true, text: 'Mail works.', say: false, how: 'name', tools: [{ tool: 'service_status' }] } : { act: false });
  guest.send(JSON.stringify({ type: 'chat', text: '@Support is mail working?' }));
  const ans = await waitFor(() => chats(bo).find((c) => c.agent && c.text === 'Mail works.'));
  assert.equal(ans.spoken, false);
  const turn = agentCalls.find((c) => c.url === '/internal/meet/turn');
  assert.equal(turn.key, 'ak'); assert.equal(turn.body.mode, 'write'); assert.equal(turn.body.host.sub, 'sub-a'); assert.equal(turn.body.host.email, 'a@osmike.com');
  assert.deepEqual(turn.body.lines.at(-1), { who: 'Gustav', text: '@Support is mail working?', kind: 'chat', mention: true, agent: false });
  assert.deepEqual(new Set(turn.body.meeting.people), new Set(['Anna Andersson', 'Bo Berg', 'Gustav']));

  // a heard line from the sidecar, labelled with the speaker's meeting name
  brainReply = () => ({ act: true, text: 'Made ticket AS-9.', say: false, how: 'name', tools: [{ tool: 'create_ticket', ticket: 'AS-9' }] });
  assert.equal((await event({ meeting: host.wel.meeting, kind: 'line', pid: bo.wel.self, name: 'ignored', text: 'Support, open a ticket please', lang: 'en' })).status, 200);
  await waitFor(() => chats(host).find((c) => c.agent && c.text === 'Made ticket AS-9.'));
  const t2 = agentCalls.filter((c) => c.url === '/internal/meet/turn').at(-1);
  assert.equal(t2.body.lines.at(-1).who, 'Bo Berg'); assert.equal(t2.body.lines.at(-1).kind, 'speech');

  // sidecar events: wrong key / via Caddy = 404
  assert.equal((await event({ meeting: host.wel.meeting, kind: 'line', text: 'x' }, { 'X-Agent-Key': 'no' })).status, 404);
  assert.equal((await event({ meeting: host.wel.meeting, kind: 'line', text: 'x' }, { 'X-Forwarded-For': '1.2.3.4' })).status, 404);

  // talk: answers are also spoken through the sidecar
  host.send(JSON.stringify({ type: 'agent', action: 'mode', mode: 'talk' }));
  await agentRes(host, 2);
  assert.ok(agentCalls.find((c) => c.url.endsWith('/mode') && c.body.mode === 'talk'));
  brainReply = () => ({ act: true, text: 'Yes, it works.', say: true, lang: 'en', how: 'name' });
  bo.send(JSON.stringify({ type: 'chat', text: 'Support, does calendar work?' }));
  const sp = await waitFor(() => chats(guest).find((c) => c.agent && c.text === 'Yes, it works.'));
  assert.equal(sp.spoken, true);
  const say = await waitFor(() => agentCalls.find((c) => c.url.endsWith('/say')));
  assert.equal(say.body.text, 'Yes, it works.'); assert.equal(say.body.host_sub, 'sub-a');

  // muted: nothing reaches the brain
  host.send(JSON.stringify({ type: 'agent', action: 'mode', mode: 'muted' }));
  await agentRes(host, 3);
  const before = agentCalls.filter((c) => c.url === '/internal/meet/turn').length;
  bo.send(JSON.stringify({ type: 'chat', text: '@Support hello?' }));
  await event({ meeting: host.wel.meeting, kind: 'line', pid: bo.wel.self, text: 'Support, are you there?' });
  await waitFor(() => chats(host).find((c) => c.text === '@Support hello?'));
  await sleep(150);
  assert.equal(agentCalls.filter((c) => c.url === '/internal/meet/turn').length, before);

  // only the host changes it; remove leaves the room
  bo.send(JSON.stringify({ type: 'agent', action: 'mode', mode: 'talk' }));
  assert.equal((await agentRes(bo, 2)).error, 'not_available');
  host.send(JSON.stringify({ type: 'agent', action: 'remove' }));
  await agentRes(host, 4);
  assert.ok(agentCalls.find((c) => c.method === 'DELETE' && c.url === `/rooms/${host.wel.meeting}`));
  await waitFor(() => bo.msgs.find((m) => m.type === 'agent-state' && !m.agent.on));

  // the chat is kept with the meeting
  host.send(JSON.stringify({ type: 'end-meeting' }));
  await waitFor(() => host.msgs.find((m) => m.type === 'ended'));
  const m = await waitFor(() => { const x = M.store.meeting(host.wel.meeting); return x && x.status !== 'live' && x; });
  assert.ok(m.chat.some((c) => c.agent && c.text === 'Mail works.'));
  assert.ok(m.chat.some((c) => c.name === 'Gustav'));
  [host, bo, guest].forEach((w) => w.close());
});

test('a host not on the preview list gets no chat and no agent; mesh rooms cannot add it', async () => {
  const B = await login('codeB'), A = await login('codeA');
  const host = await join(B, 'plainRoom');
  assert.equal(host.wel.chat_on, undefined); assert.equal(host.wel.agent, undefined);
  const n = agentCalls.length;
  host.send(JSON.stringify({ type: 'agent', action: 'add', mode: 'write' }));
  assert.equal((await agentRes(host)).error, 'not_available');
  host.send(JSON.stringify({ type: 'chat', text: 'hello' }));
  await sleep(100);
  assert.equal(host.msgs.filter((m) => m.type === 'chat').length, 0);
  assert.equal(agentCalls.length, n);
  const mh = await join(A, 'meshRoom', undefined, { media: 'mesh' });
  mh.send(JSON.stringify({ type: 'agent', action: 'add', mode: 'write' }));
  assert.equal((await agentRes(mh)).error, 'needs_sfu');
  [host, mh].forEach((w) => w.close());
});

test('aisupport starts a room for an allowed person; the agent joins when that host arrives (Writes only)', async () => {
  const post = (b, key = 'ak') => realFetch(`${base}/internal/agent/room`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Key': key }, body: JSON.stringify(b) });
  assert.equal((await post({ sub: 'sub-a', email: 'a@osmike.com', name: 'Anna Andersson' }, 'no')).status, 404);
  assert.equal((await post({ sub: 'sub-b', email: 'b@osmike.com', name: 'Bo Berg' })).status, 403);     // not on the list
  const ok = await realFetch(`${base}/internal/agent/allowed?email=a@osmike.com`, { headers: { 'X-Agent-Key': 'ak' } });
  assert.equal((await ok.json()).allowed, true);
  const r = await post({ sub: 'sub-a', email: 'a@osmike.com', name: 'Anna Andersson', tz: 'Europe/Oslo' });
  const { room_id, join_url } = await r.json();
  assert.ok(room_id && join_url.endsWith('/r/' + room_id));
  const B = await login('codeB'), A = await login('codeA');
  const n = agentCalls.filter((c) => c.url === '/rooms').length;
  const bo = await join(B, room_id);                   // someone else first: no agent yet
  await sleep(100);
  assert.equal(agentCalls.filter((c) => c.url === '/rooms').length, n);
  const host = await join(A, room_id);
  assert.equal(host.wel.is_host, true);
  const j = await waitFor(() => agentCalls.filter((c) => c.url === '/rooms')[n]);
  assert.equal(j.body.mode, 'write'); assert.equal(j.body.meeting, host.wel.meeting);
  await waitFor(() => bo.msgs.find((m) => m.type === 'agent-state' && m.agent.on && m.agent.mode === 'write'));
  assert.equal(M.store.room(room_id).agent_auto, null);   // only once
  [host, bo].forEach((w) => w.close());
});
