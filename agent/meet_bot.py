"""mikeos-meetings-agent: OsMike Support's ears and voice in meetings.osmike.com (juliasmac plan/aisupport/MEETAGENT.md).

A small media sidecar next to mikeos-meetings on 242. It never decides anything: the meetings server tells it to join a
meeting (with a LiveKit token it minted), to change mode, to speak a text, to stop; the sidecar reports back what it heard.

- Ears: subscribes to every person's MICROPHONE track (never screen-share audio), one energy VAD per person (16 kHz
  mono), an utterance ends after END_MS of quiet (max MAX_S). Each utterance -> WAV -> Whisper (the existing speech
  server on the Kittelfjäll GPU, 429 = wait) -> POST {kind:'line', pid, name, text, lang} to the meetings server.
  Muted: unsubscribes from everything (hears nothing, nothing goes to the GPU).
- Voice: one published audio track ("OsMike Support"). /say streams the reply's PCM from aisupport /internal/meet/tts
  (ElevenLabs, budget-checked there) into it, after nobody has spoken for QUIET_MS; if a person talks over it for more
  than BARGE_MS it stops (barge-in). Silence otherwise (no frames = no bandwidth).
Internal HTTP only (deploy_default network); every call carries X-Agent-Key.
"""
import asyncio
import io
import json
import logging
import os
import re
import time
import wave

import aiohttp
import numpy as np
from aiohttp import web
from livekit import rtc

LOG = logging.getLogger("meet-agent")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

KEY = os.environ.get("MEETAGENT_KEY", "")
MEETINGS = os.environ.get("MEETINGS_INTERNAL", "http://mikeos-meetings:8095").rstrip("/")
AISUPPORT = os.environ.get("AISUPPORT_INTERNAL", "http://aisupport-web:8080").rstrip("/")
STT_URL = os.environ.get("STT_URL", "http://172.18.0.1:21600").rstrip("/")
GPU_TOKEN = os.environ.get("GPU_OSMIKE_TOKEN", "")
PORT = int(os.environ.get("PORT", "8096"))
SR = 16000                       # ears
OUT_SR = 24000                   # voice (ElevenLabs pcm_24000)
FRAME = 160                      # 10 ms at 16 kHz
END_MS = int(os.environ.get("VAD_END_MS", "700"))
MAX_S = float(os.environ.get("VAD_MAX_S", "15"))
MIN_SPEECH_MS = 350
QUIET_MS = int(os.environ.get("QUIET_MS", "600"))       # wait this long without anyone speaking before talking
BARGE_MS = int(os.environ.get("BARGE_MS", "800"))       # someone talks over the agent this long -> it stops
MAX_ROOMS = int(os.environ.get("MAX_ROOMS", "6"))
HALLUCINATION = re.compile(r"^(tack för att (ni|du) (tittade|lyssnade)[.!]*|(svensk)?textning\b.*|undertext(er|ning)?\b.*|"
                           r"thanks? for watching[.!]*|thank you( for watching)?[.!]*|subtitles? by[^.]*|you|\.+|…)$", re.I)
WHISPER_PROMPT = "OsMike Support, OsMike, meetings.osmike.com."
MODES = ("talk", "write", "listen", "muted")


def wav_bytes(pcm16: np.ndarray, sr=SR) -> bytes:
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm16.astype(np.int16).tobytes())
    return b.getvalue()


class Vad:
    """Energy VAD with an adaptive noise floor and hysteresis. feed(10 ms) -> finished utterance (np.int16) or None."""

    def __init__(self):
        self.floor = -60.0
        self.buf, self.pre = [], []
        self.speech_ms = self.quiet_ms = 0
        self.active = False
        self.last_voice = 0.0

    def feed(self, x: np.ndarray):
        rms = float(np.sqrt(np.mean((x.astype(np.float32) / 32768.0) ** 2)) + 1e-9)
        db = 20 * np.log10(rms)
        loud = db > max(-48.0, self.floor + 14.0)
        if not loud:
            self.floor = 0.995 * self.floor + 0.005 * db if db > self.floor else 0.9 * self.floor + 0.1 * db
        if loud:
            self.last_voice = time.monotonic()
        if not self.active:
            self.pre.append(x); self.pre = self.pre[-30:]          # 300 ms before the start
            self.speech_ms = self.speech_ms + 10 if loud else max(0, self.speech_ms - 10)
            if self.speech_ms >= 120:
                self.active, self.buf, self.quiet_ms, self.speech_ms = True, list(self.pre), 0, 120
                self.pre = []
            return None
        self.buf.append(x)
        if loud:
            self.quiet_ms = 0; self.speech_ms += 10
        else:
            self.quiet_ms += 10
        if self.quiet_ms >= END_MS or len(self.buf) * 10 >= MAX_S * 1000:
            out, sp = np.concatenate(self.buf), self.speech_ms
            self.active, self.buf, self.speech_ms, self.quiet_ms = False, [], 0, 0
            return out if sp >= MIN_SPEECH_MS else None
        return None

    def speaking(self, now=None):
        return (now or time.monotonic()) - self.last_voice < 0.25


class AgentRoom:
    def __init__(self, app, meeting, url, token, mode, http: aiohttp.ClientSession):
        self.app, self.meeting, self.url, self.token, self.mode, self.http = app, meeting, url, token, mode, http
        self.room = rtc.Room()
        self.ears = {}            # identity -> task
        self.vads = {}            # identity -> Vad
        self.names = {}
        self.source = rtc.AudioSource(OUT_SR, 1)
        self.say_task = None
        self.stt_sem = asyncio.Semaphore(2)
        self.stats = {"lines": 0, "said_ms": 0, "frames_out": 0, "interrupted": 0, "joined": time.time()}

    async def event(self, kind, **kw):
        try:
            async with self.http.post(MEETINGS + "/internal/agent/event", json={"meeting": self.meeting, "kind": kind, **kw},
                                      headers={"X-Agent-Key": KEY}, timeout=aiohttp.ClientTimeout(total=10)) as r:
                if r.status >= 300:
                    LOG.warning("event %s -> %s", kind, r.status)
        except Exception as e:  # noqa: BLE001
            LOG.warning("event %s failed: %s", kind, e)

    async def connect(self):
        r = self.room

        @r.on("track_published")
        def _pub(pub: rtc.RemoteTrackPublication, p: rtc.RemoteParticipant):
            self._maybe_subscribe(pub)

        @r.on("track_subscribed")
        def _sub(track: rtc.Track, pub: rtc.RemoteTrackPublication, p: rtc.RemoteParticipant):
            if track.kind == rtc.TrackKind.KIND_AUDIO and pub.source == rtc.TrackSource.SOURCE_MICROPHONE:
                self.names[p.identity] = p.name or "Someone"
                old = self.ears.pop(p.identity, None)
                if old:
                    old.cancel()
                self.ears[p.identity] = asyncio.ensure_future(self._listen(track, p.identity))

        @r.on("track_unsubscribed")
        def _unsub(track, pub, p):
            t = self.ears.pop(p.identity, None)
            if t:
                t.cancel()

        @r.on("participant_disconnected")
        def _gone(p):
            t = self.ears.pop(p.identity, None)
            if t:
                t.cancel()
            self.vads.pop(p.identity, None)

        @r.on("disconnected")
        def _disc(*a):
            LOG.info("room %s disconnected", self.meeting[:8])
            if ROOMS.get(self.meeting) is self:          # the meetings server re-adds us within 30 s if the agent is still on
                ROOMS.pop(self.meeting, None)
            asyncio.ensure_future(self.event("left", why="disconnected"))

        await r.connect(self.url, self.token, options=rtc.RoomOptions(auto_subscribe=False))
        track = rtc.LocalAudioTrack.create_audio_track("support-voice", self.source)
        await r.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        for p in r.remote_participants.values():
            for pub in p.track_publications.values():
                self._maybe_subscribe(pub)
        LOG.info("joined %s as %s, mode %s, %d people", self.meeting[:8], r.local_participant.identity, self.mode,
                 len(r.remote_participants))

    def _maybe_subscribe(self, pub):
        if pub.kind == rtc.TrackKind.KIND_AUDIO and pub.source == rtc.TrackSource.SOURCE_MICROPHONE:
            pub.set_subscribed(self.mode != "muted")

    def set_mode(self, mode):
        if mode == self.mode:
            return
        self.mode = mode
        for p in self.room.remote_participants.values():
            for pub in p.track_publications.values():
                self._maybe_subscribe(pub)
        if mode == "muted":
            for t in self.ears.values():
                t.cancel()
            self.ears.clear(); self.vads.clear()
        if mode != "talk":
            self.stop()
        LOG.info("room %s mode -> %s", self.meeting[:8], mode)

    async def _listen(self, track, ident):
        vad = self.vads.setdefault(ident, Vad())
        stream = rtc.AudioStream(track, sample_rate=SR, num_channels=1)
        rest = np.zeros(0, dtype=np.int16)
        try:
            async for ev in stream:
                if self.mode == "muted":
                    continue
                x = np.concatenate([rest, np.frombuffer(ev.frame.data, dtype=np.int16)])
                n = len(x) // FRAME
                for i in range(n):
                    utt = vad.feed(x[i * FRAME:(i + 1) * FRAME])
                    if utt is not None:
                        asyncio.ensure_future(self._transcribe(ident, utt, time.time() - len(utt) / SR))
                rest = x[n * FRAME:]
        except asyncio.CancelledError:
            pass
        finally:
            await stream.aclose()

    async def _transcribe(self, ident, pcm, started):
        if self.mode == "muted":
            return
        peak = 20 * np.log10(float(np.max(np.abs(pcm.astype(np.float32)))) / 32768.0 + 1e-9)
        if peak < -45:
            return
        async with self.stt_sem:
            text, lang = await self._whisper(wav_bytes(pcm))
        text = re.sub(r"\s+", " ", text or "").strip()
        if not text or HALLUCINATION.match(text) or self.mode == "muted":
            return
        self.stats["lines"] += 1
        LOG.info("heard %s (%s, %.1fs): %s", self.names.get(ident, "?"), lang, len(pcm) / SR, text[:120])
        await self.event("line", pid=ident, name=self.names.get(ident, "Someone"), text=text[:1000], lang=lang,
                         at=int(started * 1000), secs=round(len(pcm) / SR, 2))

    async def _whisper(self, wav):
        for attempt in range(20):
            fd = aiohttp.FormData()
            fd.add_field("model", "large-v3-turbo"); fd.add_field("response_format", "verbose_json"); fd.add_field("prompt", WHISPER_PROMPT)
            fd.add_field("file", wav, filename="u.wav", content_type="audio/wav")
            try:
                async with self.http.post(STT_URL + "/v1/audio/transcriptions", data=fd, headers={"Authorization": "Bearer " + GPU_TOKEN},
                                          timeout=aiohttp.ClientTimeout(total=60)) as r:
                    if r.status in (429, 502, 503):
                        await asyncio.sleep(min(6, float(r.headers.get("retry-after") or 2)))
                        continue
                    if r.status != 200:
                        LOG.warning("whisper %s", r.status)
                        return "", ""
                    j = await r.json()
                    return j.get("text") or "", (j.get("language") or "")[:2]
            except Exception as e:  # noqa: BLE001
                LOG.warning("whisper failed: %s", e)
                await asyncio.sleep(2)
        return "", ""

    def someone_speaking(self):
        now = time.monotonic()
        return any(v.speaking(now) for v in self.vads.values())

    def stop(self):
        if self.say_task and not self.say_task.done():
            self.say_task.cancel()

    def say(self, text, lang, host_sub, ref):
        self.stop()
        self.say_task = asyncio.ensure_future(self._say(text, lang, host_sub, ref))

    async def _say(self, text, lang, host_sub, ref):
        t0 = time.monotonic()
        # don't talk over people: wait for QUIET_MS of nobody speaking (at most 8 s, then give up = the chat has it)
        quiet_since = None
        while True:
            if not self.someone_speaking():
                quiet_since = quiet_since or time.monotonic()
                if (time.monotonic() - quiet_since) * 1000 >= QUIET_MS:
                    break
            else:
                quiet_since = None
            if time.monotonic() - t0 > 8:
                await self.event("said", ref=ref, ok=False, why="people kept talking")
                return
            await asyncio.sleep(0.05)
        spoken_ms, over_ms, buf = 0, 0, b""
        samples = OUT_SR // 50                               # 20 ms frames
        try:
            async with self.http.post(AISUPPORT + "/internal/meet/tts", json={"text": text, "lang": lang, "meeting": self.meeting, "host_sub": host_sub},
                                      headers={"X-Meet-Key": KEY}, timeout=aiohttp.ClientTimeout(total=60)) as r:
                if r.status != 200:
                    why = (await r.json(content_type=None) or {}).get("refused", str(r.status))
                    LOG.info("voice refused (%s) in %s", why, self.meeting[:8])
                    await self.event("said", ref=ref, ok=False, why=why)
                    return
                await self.event("speaking", ref=ref, on=True)
                LOG.info("speaking in %s (first audio after %d ms): %s", self.meeting[:8], int((time.monotonic() - t0) * 1000), text[:80])
                async for chunk in r.content.iter_chunked(4800):
                    buf += chunk
                    while len(buf) >= samples * 2:
                        fr = rtc.AudioFrame(buf[:samples * 2], OUT_SR, 1, samples)
                        buf = buf[samples * 2:]
                        await self.source.capture_frame(fr)
                        self.stats["frames_out"] += 1
                        spoken_ms += 20
                        over_ms = over_ms + 20 if self.someone_speaking() else 0
                        if over_ms >= BARGE_MS:
                            self.stats["interrupted"] += 1
                            LOG.info("barge-in in %s after %d ms", self.meeting[:8], spoken_ms)
                            self.source.clear_queue()
                            await self.event("said", ref=ref, ok=True, interrupted=True, ms=spoken_ms)
                            return
            await self.source.wait_for_playout()
            self.stats["said_ms"] += spoken_ms
            LOG.info("said %d ms in %s", spoken_ms, self.meeting[:8])
            await self.event("said", ref=ref, ok=True, ms=spoken_ms)
        except asyncio.CancelledError:
            self.source.clear_queue()
            await self.event("said", ref=ref, ok=True, interrupted=True, ms=spoken_ms)
        except Exception as e:  # noqa: BLE001
            LOG.warning("say failed: %s", e)
            await self.event("said", ref=ref, ok=False, why="error")
        finally:
            await self.event("speaking", ref=ref, on=False)

    async def close(self):
        self.stop()
        for t in self.ears.values():
            t.cancel()
        try:
            await self.room.disconnect()
        except Exception:  # noqa: BLE001
            pass


# ------------------------------------------------------------------------------------------------ HTTP ---
ROOMS: dict = {}


def auth(request):
    if not KEY or request.headers.get("X-Agent-Key") != KEY:
        raise web.HTTPUnauthorized()


async def join(request):
    auth(request)
    b = await request.json()
    mid, mode = str(b.get("meeting") or ""), b.get("mode")
    if not re.fullmatch(r"[A-Za-z0-9]{6,40}", mid) or mode not in MODES or not b.get("url") or not b.get("token"):
        raise web.HTTPBadRequest()
    if mid in ROOMS:
        ROOMS[mid].set_mode(mode)
        return web.json_response({"ok": True, "already": True})
    if len(ROOMS) >= MAX_ROOMS:
        return web.json_response({"ok": False, "error": "busy"}, status=503)
    ar = AgentRoom(request.app, mid, b["url"], b["token"], mode, request.app["http"])
    ROOMS[mid] = ar
    try:
        await ar.connect()
    except Exception as e:  # noqa: BLE001
        ROOMS.pop(mid, None)
        LOG.warning("join %s failed: %s", mid[:8], e)
        return web.json_response({"ok": False, "error": "join_failed"}, status=502)
    return web.json_response({"ok": True})


def room_of(request):
    auth(request)
    ar = ROOMS.get(request.match_info["mid"])
    if not ar:
        raise web.HTTPNotFound()
    return ar


async def mode(request):
    ar = room_of(request)
    m = (await request.json()).get("mode")
    if m not in MODES:
        raise web.HTTPBadRequest()
    ar.set_mode(m)
    return web.json_response({"ok": True})


async def say(request):
    ar = room_of(request)
    b = await request.json()
    if ar.mode != "talk":
        return web.json_response({"ok": False, "error": "not_talk_mode"}, status=409)
    ar.say(str(b.get("text") or "")[:600], b.get("lang"), b.get("host_sub"), b.get("ref"))
    return web.json_response({"ok": True})


async def stop(request):
    room_of(request).stop()
    return web.json_response({"ok": True})


async def leave(request):
    ar = room_of(request)
    ROOMS.pop(ar.meeting, None)
    await ar.close()
    LOG.info("left %s (%s)", ar.meeting[:8], json.dumps(ar.stats))
    return web.json_response({"ok": True, "stats": ar.stats})


async def health(request):
    return web.json_response({"ok": True, "rooms": len(ROOMS),
                              "detail": {k[:8]: {"mode": v.mode, **v.stats} for k, v in ROOMS.items()} if request.query.get("k") == KEY else None})


async def on_start(app):
    app["http"] = aiohttp.ClientSession()


async def on_stop(app):
    for ar in list(ROOMS.values()):
        await ar.close()
    await app["http"].close()


def make_app():
    app = web.Application(client_max_size=256 * 1024)
    app.router.add_post("/rooms", join)
    app.router.add_post("/rooms/{mid}/mode", mode)
    app.router.add_post("/rooms/{mid}/say", say)
    app.router.add_post("/rooms/{mid}/stop", stop)
    app.router.add_delete("/rooms/{mid}", leave)
    app.router.add_get("/healthz", health)
    app.on_startup.append(on_start)
    app.on_cleanup.append(on_stop)
    return app


if __name__ == "__main__":
    if not KEY:
        raise SystemExit("MEETAGENT_KEY missing")
    web.run_app(make_app(), port=PORT, access_log=None)
