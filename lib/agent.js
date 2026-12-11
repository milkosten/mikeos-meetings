// OsMike Support in a meeting (MEETAGENT, juliasmac plan/aisupport/MEETAGENT.md).
//
// The host adds the support agent to a live SFU meeting and picks its mode; everyone sees it as a participant tile.
//   talk    answers out loud (ElevenLabs voice, through the media sidecar's LiveKit track) and in the chat
//   write   answers in the chat only            listen  silent; does tool actions when asked, one line in the chat
//   muted   hears nothing, does nothing
// Pieces: this module keeps the agent's state per live meeting and its context lines; the media sidecar
// (mikeos-meetings-agent) joins LiveKit, transcribes each person's microphone and speaks; aisupport-web decides and
// answers (/internal/meet/turn: KEV + Qwen + the public/write-only support tools on behalf of the host) and voices
// (/internal/meet/tts, on aisupport's daily cap). Only the host (host_sub) may add, change or remove the agent.
// Switch: MEETAGENT=off|preview|on (preview = only hosts in MEETAGENT_HOSTS). Off: nothing here runs.
export const MODES = ['talk', 'write', 'listen', 'muted'];
export const AGENT_NAME = 'OsMike Support';
export const MODE_WORD = { talk: 'Talks', write: 'Writes only', listen: 'Listens and acts', muted: 'Muted' };
const MENTION = /@support\b/i;

export function createAgent({ cfg, env, store, log, fetchImpl, liveRooms, lkToken, send, saveSoon }) {
  const A = {
    mode: ['on', 'preview'].includes(env.MEETAGENT) ? env.MEETAGENT : 'off',
    hosts: new Set(String(env.MEETAGENT_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)),
    key: env.MEETAGENT_KEY || '',
    sidecar: (env.MEETAGENT_SIDECAR || 'http://mikeos-meetings-agent:8096').replace(/\/+$/, ''),
    brain: (env.MEETAGENT_BRAIN || 'http://aisupport-web:8080').replace(/\/+$/, ''),
  };
  const ready = () => A.mode !== 'off' && !!A.key;
  const identityOf = (live) => `osmike-agent-${live.meetingId.slice(0, 10)}`;

  // Is the agent offered to this signed-in person (as host)?
  function allowedFor(user) {
    if (!ready() || !user?.sub) return false;
    return A.mode === 'on' || A.hosts.has(String(user.email || '').toLowerCase());
  }
  // Chat + the agent exist in a meeting when the switch is on, or (preview) when the meeting's host is on the list.
  function roomOn(live) {
    if (!ready()) return false;
    if (A.mode === 'on') return true;
    const m = store.meeting(live.meetingId);
    return !!m?.host_sub && A.hosts.has(String(hostOf(live, m).email || '').toLowerCase());
  }
  const isHost = (live, ws) => { const m = store.meeting(live.meetingId); return !!(m && ws.user && m.host_sub === ws.user.sub); };
  const state = (live) => (live.agent ? { on: true, mode: live.agent.mode, speaking: !!live.agent.speaking, name: AGENT_NAME,
    identity: identityOf(live), mode_word: MODE_WORD[live.agent.mode] } : { on: false });
  const broadcast = (live, obj) => { for (const [, o] of live.peers) send(o, obj); };
  const pushState = (live) => broadcast(live, { type: 'agent-state', agent: state(live) });

  async function call(base, path, body, method = 'POST', timeout = 15000, key = 'X-Agent-Key') {
    try {
      const r = await fetchImpl(base + path, { method, headers: { 'Content-Type': 'application/json', [key]: A.key },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
      let j = {}; try { j = await r.json(); } catch { /* */ }
      return { status: r.status, ok: r.ok, json: j };
    } catch (e) { return { status: 0, ok: false, json: { error: e.message } }; }
  }

  // ---- chat (everyone; the agent's answers land here too) ----
  function chatPush(live, item) {
    live.chat = live.chat || [];
    const msg = { id: (live.chatSeq = (live.chatSeq || 0) + 1), at: Date.now(), ...item };
    live.chat.push(msg); if (live.chat.length > 300) live.chat.shift();
    const m = store.meeting(live.meetingId);
    if (m) { m.chat = m.chat || []; m.chat.push({ at: msg.at, name: msg.name || null, text: msg.text, agent: !!msg.agent, system: !!msg.system, spoken: !!msg.spoken });
      if (m.chat.length > 2000) m.chat.shift(); saveSoon(m); }
    broadcast(live, { type: 'chat', msg });
    return msg;
  }
  function onChat(live, ws, text) {
    if (!roomOn(live)) return;
    text = String(text || '').replace(/[\x00-\x08\x0b-\x1f]/g, '').trim().slice(0, 1000);
    if (!text) return;
    if ((ws.chatTimes = (ws.chatTimes || []).filter((t) => Date.now() - t < 10_000)).length >= 8) return send(ws, { type: 'error', error: 'chat_too_fast' });
    ws.chatTimes.push(Date.now());
    chatPush(live, { pid: ws.peerId, name: ws.name, text });
    if (live.agent) feed(live, { who: ws.name, text, kind: 'chat', mention: MENTION.test(text) });
  }

  // ---- host controls ----
  async function onControl(live, ws, msg) {
    const reply = (o) => send(ws, { type: 'agent-result', ...o });
    if (!allowedFor(ws.user) || !roomOn(live)) return reply({ ok: false, error: 'not_available' });
    if (!isHost(live, ws)) return reply({ ok: false, error: 'only_the_host' });
    if (live.media !== 'sfu') return reply({ ok: false, error: 'needs_sfu' });
    const action = String(msg.action || '');
    if (action === 'remove') {
      if (!live.agent) return reply({ ok: true });
      const ag = live.agent; live.agent = null;
      call(A.sidecar, `/rooms/${live.meetingId}`, null, 'DELETE');
      log('meeting', live.meetingId, 'agent removed by', ws.name);
      chatPush(live, { system: true, text: `${ws.name} removed ${AGENT_NAME}.` });
      pushState(live); void ag; return reply({ ok: true });
    }
    const mode = MODES.includes(msg.mode) ? msg.mode : 'write';
    if (live.agent) {
      if (live.agent.mode === mode) return reply({ ok: true });
      live.agent.mode = mode; live.agent.since = Date.now();
      if (mode === 'muted') { live.agent.queue = []; live.agent.speaking = false; }
      call(A.sidecar, `/rooms/${live.meetingId}/mode`, { mode });
      log('meeting', live.meetingId, 'agent mode', mode, 'by', ws.name);
      chatPush(live, { system: true, text: `${ws.name} set ${AGENT_NAME} to ${MODE_WORD[mode]}.` });
      pushState(live); return reply({ ok: true });
    }
    // add: the sidecar joins the SFU room with its own token (never a /ws peer: it never keeps a meeting alive)
    const m = store.meeting(live.meetingId);
    live.agent = { mode, since: Date.now(), by: ws.user.sub, tz: cleanTz(msg.tz), queue: [], lines: [], busy: false, speaking: false };
    pushState(live);
    const r = await mediaJoin(live);
    if (!r.ok) {
      log('meeting', live.meetingId, 'agent join failed', r.status, r.json?.error || '');
      live.agent = null; pushState(live);
      return reply({ ok: false, error: r.json?.error === 'busy' ? 'busy' : 'join_failed' });
    }
    log('meeting', live.meetingId, 'agent added', mode, 'by', ws.name, m?.title || '');
    chatPush(live, { system: true, text: `${ws.name} added ${AGENT_NAME} (${MODE_WORD[mode]}). Say "Support, …" or write @Support to ask it.` });
    reply({ ok: true });
  }

  const mediaJoin = (live) => call(A.sidecar, '/rooms', { meeting: live.meetingId, url: cfg.LIVEKIT_URL,
    token: lkToken(live.meetingId, identityOf(live), AGENT_NAME, 6 * 3600), mode: live.agent.mode }, 'POST', 20000);
  // The sidecar may restart (deploy) or lose the SFU: every 30 s each meeting with the agent asks it to be there
  // (idempotent: an agent already in the room only gets its mode re-applied).
  if (ready()) {
    const t = setInterval(() => {
      for (const live of liveRooms.values()) {
        if (!live.agent || live.agent.rejoining || Date.now() - live.agent.since < 20_000) continue;
        live.agent.rejoining = true;
        mediaJoin(live).then((r) => { if (r.ok && !r.json?.already) log('meeting', live.meetingId, 'agent media rejoined'); })
          .finally(() => { if (live.agent) live.agent.rejoining = false; });
      }
    }, 30_000); t.unref?.();
  }

  // ---- what the agent hears and reads -> the brain -> chat / voice ----
  function feed(live, line) {
    const ag = live.agent;
    if (!ag || ag.mode === 'muted') return;
    ag.lines.push({ ...line, at: Date.now() }); if (ag.lines.length > 40) ag.lines.shift();
    if (line.agent) return;
    ag.queue.push(ag.lines.length);       // judge the line in its own context (the lines up to it)
    if (ag.queue.length > 6) ag.queue.shift();
    pump(live);
  }
  async function pump(live) {
    const ag = live.agent;
    if (!ag || ag.busy || !ag.queue.length) return;
    ag.busy = true;
    try {
      while (live.agent === ag && ag.queue.length && ag.mode !== 'muted') {
        const upto = ag.queue.shift();
        const lines = ag.lines.slice(0, upto).slice(-25);
        const m = store.meeting(live.meetingId);
        const host = hostOf(live, m);
        const r = await call(A.brain, '/internal/meet/turn', { mode: ag.mode, host,
          meeting: { id: live.meetingId, title: m?.title || null, host_name: m?.host_name || host.name, tz: ag.tz,
            local_time: localTime(ag.tz), people: [...live.peers.values()].map((o) => o.name) },
          lines: lines.map((l) => ({ who: l.who, text: l.text, kind: l.kind, lang: l.lang, mention: !!l.mention, agent: !!l.agent })) },
        'POST', 60000, 'X-Meet-Key');
        if (live.agent !== ag || ag.mode === 'muted') break;
        if (!r.ok) { log('meeting', live.meetingId, 'agent brain', r.status); continue; }
        const j = r.json || {};
        if (!j.act || !j.text) continue;
        const spoken = j.say && ag.mode === 'talk';
        const msg = chatPush(live, { agent: true, name: AGENT_NAME, text: j.text, spoken, tools: (j.tools || []).map((t) => t.tool) });
        ag.lines.push({ who: AGENT_NAME, text: j.text, kind: spoken ? 'speech' : 'chat', agent: true, at: Date.now() });
        log('meeting', live.meetingId, 'agent', spoken ? 'answers aloud' : 'answers in chat', `(${j.how || ''}${j.tools?.length ? ', tools ' + j.tools.map((t) => t.tool).join('+') : ''})`);
        if (spoken) {
          const s = await call(A.sidecar, `/rooms/${live.meetingId}/say`, { text: j.text, lang: j.lang, host_sub: host.sub, ref: msg.id });
          if (!s.ok) log('meeting', live.meetingId, 'agent say', s.status);
          else if (m) { (m.agent_said = m.agent_said || []).push({ at: Date.now(), text: j.text, ref: msg.id }); saveSoon(m); }
        }
      }
    } finally { ag.busy = false; }
    if (live.agent === ag && ag.queue.length) pump(live);
  }
  function hostOf(live, m) {
    for (const [, o] of live.peers) if (o.user?.sub && o.user.sub === m?.host_sub) return { sub: o.user.sub, email: o.user.email || '', name: o.user.name || '' };
    const s = m?.host_sub && store.latestSessionFor(m.host_sub);
    return { sub: m?.host_sub || '', email: s?.user?.email || '', name: m?.host_name || s?.user?.name || '' };
  }

  // ---- sidecar events (internal HTTP, key + never through Caddy) ----
  function onEvent(req, res) {
    if (!A.key || req.get('x-agent-key') !== A.key || req.get('x-forwarded-for')) return res.status(404).json({ error: 'not_found' });
    const b = req.body || {};
    const live = [...liveRooms.values()].find((l) => l.meetingId === String(b.meeting || ''));
    if (!live || !live.agent) return res.json({ ok: false, gone: true });
    const ag = live.agent;
    if (b.kind === 'line') {
      const text = String(b.text || '').slice(0, 1000).trim();
      const who = live.peers.get(String(b.pid || ''))?.name || String(b.name || 'Someone').slice(0, 60);
      if (text && ag.mode !== 'muted') {
        log('meeting', live.meetingId, 'agent heard', who, `${b.secs || '?'}s`);
        feed(live, { who, text, kind: 'speech', lang: ['sv', 'en'].includes(b.lang) ? b.lang : undefined });
      }
    } else if (b.kind === 'speaking') {
      ag.speaking = !!b.on; pushState(live);
    } else if (b.kind === 'said') {
      log('meeting', live.meetingId, 'agent voice', b.ok ? (b.interrupted ? `interrupted after ${b.ms} ms` : `${b.ms} ms`) : `not spoken (${b.why})`);
      if (!b.ok && b.why === 'daily_cap') chatPush(live, { system: true, text: `${AGENT_NAME}'s voice is resting for today; it answers in the chat.` });
    } else if (b.kind === 'left') {
      log('meeting', live.meetingId, 'agent media left', b.why || '');
    }
    res.json({ ok: true });
  }

  // ---- a meeting started from aisupport.osmike.com ("Start a meeting with OsMike Support") ----
  // aisupport asks (internal, key) for a room hosted by the signed-in person, with the agent to be added as soon as the
  // host is in (default Writes only). Only for people the agent is offered to (same gate as the lifebuoy button).
  const internalOk = (req) => !!A.key && req.get('x-agent-key') === A.key && !req.get('x-forwarded-for');
  function onAllowed(req, res) {
    if (!internalOk(req)) return res.status(404).json({ error: 'not_found' });
    res.json({ allowed: allowedFor({ sub: 'x', email: String(req.query.email || '') }) });
  }
  function onStartRoom(req, res, newRoomId, joinUrl) {
    if (!internalOk(req)) return res.status(404).json({ error: 'not_found' });
    const b = req.body || {};
    const user = { sub: String(b.sub || ''), email: String(b.email || ''), name: String(b.name || '').slice(0, 80) };
    if (!user.sub || !allowedFor(user)) return res.status(403).json({ error: 'not_available' });
    const roomId = newRoomId();
    const mode = MODES.includes(b.mode) && b.mode !== 'muted' ? b.mode : 'write';
    store.putRoom(roomId, { host_sub: user.sub, host_name: user.name || null, created: Date.now(), title: 'Meeting with OsMike Support',
      agent_auto: { mode, tz: cleanTz(b.tz) }, from: 'aisupport' });
    log('room', roomId, 'started from aisupport by', user.name || user.sub, 'agent', mode);
    res.json({ room_id: roomId, join_url: joinUrl(roomId) });
  }
  // The host has joined a room that was started from aisupport: add the agent once (the host can change it after).
  function onJoined(live, ws) {
    const r = store.room(String(ws.roomId || ''));
    if (!r?.agent_auto || live.agent || !ws.user?.sub || ws.user.sub !== r.host_sub || live.media !== 'sfu') return;
    const auto = r.agent_auto;
    store.putRoom(ws.roomId, { agent_auto: null });
    onControl(live, ws, { action: 'add', mode: auto.mode, tz: auto.tz }).catch((e) => log('agent auto-add', e.message));
  }

  function onEnd(live) {
    if (!live.agent) return;
    live.agent = null;
    call(A.sidecar, `/rooms/${live.meetingId}`, null, 'DELETE');
  }

  return {
    ready, allowedFor, state, onChat, onControl, onEvent, onEnd, chatPush, onAllowed, onStartRoom, onJoined,
    welcome: (live, ws) => (roomOn(live) ? { chat_on: true, agent: state(live), agent_allowed: allowedFor(ws.user) && isHost(live, ws),
      chat: (live.chat || []).slice(-80) } : {}),
    info: () => ({ mode: A.mode, hosts: A.hosts.size, key: !!A.key }),
  };
}

function cleanTz(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: String(tz) }); return String(tz).slice(0, 60); } catch { return 'UTC'; }
}
function localTime(tz) {
  try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date()); }
  catch { return new Date().toISOString(); }
}
