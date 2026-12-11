#!/usr/bin/env python3
"""Live proof of MEETAGENT: two signed-in test accounts + OsMike Support in one real meetings.osmike.com meeting.

  python3 scripts/agent_e2e.py --shots DIR [--modes write,listen,talk,muted] [--keep]

Runs on latidude only as the DRIVER (HTTP sign-in + CDP messages); both Chromes run headless on a build machine
(default Kittelfjäll CPU, reached over ssh with port forwards; never its GPU). No sound is ever played aloud: Chrome runs
with --mute-audio, and each Chrome's microphone is replaced (getUserMedia override) by a WebAudio stream we feed with
espeak-ng WAVs on demand (window.__say). That the agent's VOICE reaches the other person is proven by the level the
other browser measures on the agent's received audio track (orb analyser), plus the server + sidecar logs.
meshtest4 = host, meshtest5 = the other person. Passwords from ~/.config/osmike/ai-keys.env (never printed).
"""
import argparse, base64, json, os, shlex, subprocess, sys, tempfile, time, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from live_e2e import Browser, env, SITE, SID  # noqa: E402
FAILS = []


def check(ok, msg):
    print(("PASS " if ok else "FAIL ") + msg, flush=True)
    if not ok:
        FAILS.append(msg)
sys.path.insert(0, "/opt/projects/mikeos-laptop-ui/stats")
from osmike_surf import WS  # noqa: E402

KSSH = ["ssh", "-o", "ProxyCommand=ssh -i %s -W %%h:%%p root@91.98.177.242" % os.path.expanduser("~/.ssh/mikeos_media"), "-p", "20031",
        "-i", os.path.expanduser("~/.ssh/kindle_ed25519"), "-o", "IdentitiesOnly=yes", "-o", "ExitOnForwardFailure=yes", "milko@127.0.0.1"]

FAKE_MIC = r"""(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let ctx = null, dest = null;
  // a WebAudio destination with nothing playing emits no audio frames (MediaRecorder then records nothing), so a
  // -80 dB hum keeps the microphone 'live' between the spoken lines, like a real quiet room
  const ensure = () => { if (!ctx) { ctx = new AudioContext({ sampleRate: 48000 }); dest = ctx.createMediaStreamDestination();
    const os = ctx.createOscillator(), g = ctx.createGain(); g.gain.value = 0.0001; os.connect(g); g.connect(dest); os.start(); ctx.resume(); } return dest; };
  navigator.mediaDevices.getUserMedia = async (c) => {
    const out = new MediaStream();
    if (c && c.video) { try { (await orig({ video: c.video })).getVideoTracks().forEach((t) => out.addTrack(t)); } catch (e) { /* no camera */ } }
    if (c && c.audio) ensure().stream.getAudioTracks().forEach((t) => out.addTrack(t.clone()));
    return out;
  };
  window.__said = 0;
  window.__say = async (b64) => {
    ensure(); if (ctx.state !== 'running') await ctx.resume();
    const ab = await ctx.decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer);
    const s = ctx.createBufferSource(); s.buffer = ab; s.connect(dest); s.start(); window.__said++; return ab.duration;
  };
  // the agent's level as this browser receives it (max since the last read), sampled from the orb analyser
  window.__agentMax = 0;
  setInterval(() => { try { const a = window.osmikeMeeting && window.osmikeMeeting.agent && window.osmikeMeeting.agent();
    if (a && a.level > window.__agentMax) window.__agentMax = a.level; } catch (e) {} }, 50);
})();"""


RSSH = ["ssh", "-i", os.path.expanduser("~/.ssh/saac_r_ed25519"), "-o", "IdentitiesOnly=yes", "-o", "ExitOnForwardFailure=yes", "milko@135.181.164.136"]
CHROME_ARGS = ("--headless=new --disable-gpu --mute-audio --remote-debugging-port=%d --use-fake-ui-for-media-stream "
               "--use-fake-device-for-media-stream --autoplay-policy=no-user-gesture-required --no-first-run "
               "--no-default-browser-check --window-size=1280,860")


class RChrome:
    """A headless Chrome on a build machine, driven over an ssh port forward.
    r: Chromium from the Playwright image in a throwaway container (--network host, 3 CPUs, nice 19).
    kittel: the installed google-chrome (CPU only)."""

    def __init__(self, port, tag, host="r"):
        self.port, self.host, self.tag = port, host, tag
        args = CHROME_ARGS % port
        if host == "r":
            cmd = ("exec nice -n 19 docker run --rm --init --name meetagent-%s --network host --cpus 3 --memory 2g "
                   "--entrypoint /ms-playwright/chromium-1200/chrome-linux64/chrome mcr.microsoft.com/playwright/python:v1.57.0-noble "
                   "--no-sandbox --user-data-dir=/tmp/u %s about:blank") % (tag, args)
            base = RSSH
        else:
            cmd = ("d=$(mktemp -d /tmp/meetagent-%s-XXXX); trap 'rm -rf $d' EXIT; exec nice -n 10 google-chrome --user-data-dir=$d %s about:blank") % (tag, args)
            base = KSSH
        self.p = subprocess.Popen(base[:1] + ["-L", "%d:127.0.0.1:%d" % (port, port)] + base[1:] + ["bash -c " + shlex.quote(cmd)],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        tabs = None
        for _ in range(80):
            try:
                tabs = json.load(urllib.request.urlopen("http://127.0.0.1:%d/json" % port, timeout=2)); break
            except Exception:
                time.sleep(0.5)
        tab = [t for t in tabs if t["type"] == "page"][0]
        self.ws, self.n = WS(tab["webSocketDebuggerUrl"]), 0
        self.call("Page.enable")
        self.call("Page.addScriptToEvaluateOnNewDocument", source=FAKE_MIC)

    def call(self, method, **params):
        self.n += 1; self.ws.send(json.dumps({"id": self.n, "method": method, "params": params}))
        while True:
            m = json.loads(self.ws.recv())
            if m.get("id") == self.n:
                if "error" in m:
                    raise RuntimeError("%s: %s" % (method, m["error"].get("message")))
                return m.get("result", {})

    def js(self, expr):
        r = self.call("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if r.get("exceptionDetails"):
            raise RuntimeError(str(r["exceptionDetails"])[:300])
        return r.get("result", {}).get("value")

    def open(self, url, wait_for=None):
        self.call("Page.navigate", url=url)
        for _ in range(120):
            time.sleep(0.25)
            try:
                if self.js("document.readyState") == "complete" and (not wait_for or self.js("!!document.querySelector(%s)" % json.dumps(wait_for))):
                    break
            except Exception:
                pass
        time.sleep(0.6)

    def view(self, width, dark=True):
        self.call("Emulation.setDeviceMetricsOverride", width=width, height=860 if width > 600 else 844, deviceScaleFactor=1, mobile=width < 600)
        self.call("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": "dark" if dark else "light"}])

    def shot(self, path):
        time.sleep(0.4)
        d = self.call("Page.captureScreenshot", format="png")
        open(path, "wb").write(base64.b64decode(d["data"]))
        print("  shot", os.path.basename(path), flush=True)

    def say(self, wav):
        return self.js("window.__say(%s)" % json.dumps(base64.b64encode(open(wav, "rb").read()).decode()))

    def energy(self):
        """WebRTC receive stats of the agent's audio track in this browser: total audio energy + bytes (no WebAudio needed)."""
        return self.js("""(async () => { const r = window.osmikeMeeting && window.osmikeMeeting.room && window.osmikeMeeting.room(); if (!r) return null;
          for (const p of r.remoteParticipants.values()) { if (!p.identity.startsWith('osmike-agent-')) continue;
            for (const pub of p.trackPublications.values()) { if (pub.kind !== 'audio' || !pub.track) continue;
              const st = await pub.track.getRTCStatsReport(); let o = null;
              st.forEach((x) => { if (x.type === 'inbound-rtp' && x.kind === 'audio') o = { energy: x.totalAudioEnergy || 0, bytes: x.bytesReceived || 0, level: x.audioLevel || 0, secs: x.totalSamplesDuration || 0 }; });
              return o; } } return null; })()""") or {}

    def agent(self):
        return self.js("window.osmikeMeeting && window.osmikeMeeting.agent ? window.osmikeMeeting.agent() : null") or {}

    def close(self):
        try:
            self.call("Browser.close")
        except Exception:
            pass
        try:
            self.p.terminate(); self.p.wait(5)
        except Exception:
            self.p.kill()
        if self.host == "r":
            subprocess.run(RSSH + ["docker rm -f meetagent-%s >/dev/null 2>&1 || true" % self.tag], timeout=30)


def wait(fn, secs, step=0.5):
    t0 = time.time()
    while time.time() - t0 < secs:
        v = fn()
        if v:
            return v
        time.sleep(step)
    return None


def agent_lines(c):
    return [l for l in c.agent().get("chat", []) if l.startswith("OsMike Support AI")]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", required=True)
    ap.add_argument("--modes", default="write,listen,talk,muted")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--host", default="r", choices=["r", "kittel"])
    ap.add_argument("--no-notes", action="store_true", help="do not wait for the transcript (e.g. the speech server is down)")
    a = ap.parse_args()
    modes = a.modes.split(",")
    os.makedirs(a.shots, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="meetagent-")
    S = {}
    lines = {
        "w_voice": "Support, is the mail service working right now?",
        "l_none": "Okay. Let's move on to the budget for next quarter. I think we can keep it as it is.",
        "l_ticket": "Support, please open a support ticket. This is a test from the meeting check: calendar invites are not arriving.",
        "t_voice": "Support, in one sentence, what is OsMike Meetings?",
        "m_voice": "Support, can you hear me now?",
    }
    for k, t in lines.items():
        S[k] = os.path.join(tmp, k + ".wav")
        subprocess.run(["espeak-ng", "-v", "en-us", "-s", "150", "-w", S[k], t], check=True)

    b4, b5 = Browser(), Browser()
    st, _, _ = b4.req(b4.to_callback("meshtest4@osmike.com", env("MESHTEST4_PASSWORD")))
    check(st == 302, "meshtest4 (host) signed in")
    st, _, _ = b5.req(b5.to_callback("meshtest5@osmike.com", env("MESHTEST5_PASSWORD")))
    check(st == 302, "meshtest5 signed in")
    st, room = b4.api("/api/rooms", "POST", {"title": "MEETAGENT test meeting"})
    check(st == 200 and room.get("room_id"), "room %s" % room.get("room_id"))
    rid = room["room_id"]
    h, o = RChrome(9461, "host", a.host), RChrome(9462, "other", a.host)
    meeting_id = None
    try:
        for c, b in ((h, b4), (o, b5)):
            c.call("Network.setCookie", name=SID, value=b.sid(), url=SITE + "/", secure=True, httpOnly=True, sameSite="Lax", path="/")
            c.view(1280)
        h.open("%s/r/%s" % (SITE, rid), "#joinf"); h.js("document.querySelector('#joinf button[type=submit]').click()")
        time.sleep(3)
        o.open("%s/r/%s" % (SITE, rid), "#joinf"); o.js("document.querySelector('#joinf button[type=submit]').click()")
        check(wait(lambda: h.js("document.querySelectorAll('.tile').length") >= 2 and o.js("document.querySelectorAll('.tile').length") >= 2, 40),
              "both people are in the call")
        meeting_id = h.js("(window.osmikeMeeting.room() && window.osmikeMeeting.room().name) || ''")
        check(h.js("!document.querySelector('#agentbtn').hidden") and o.js("document.querySelector('#agentbtn').hidden"),
              "only the host has the OsMike Support button")
        check(not o.js("document.querySelector('#chatbtn').hidden"), "everyone has the chat button")

        # host adds the agent through the real button + menu
        h.js("document.querySelector('#agentbtn').click()")
        time.sleep(0.4)
        h.shot(os.path.join(a.shots, "01-host-menu-add.png"))
        h.js("document.querySelector('#agentmenu button[data-mode=\"write\"]').click()")
        check(wait(lambda: h.agent().get("tile") and o.agent().get("tile"), 30), "the agent's tile appears for both")
        check(wait(lambda: o.agent().get("mode") == "write", 10), "both see the mode: Writes only")
        h.js("document.querySelector('#chatbtn').click()"); o.js("document.querySelector('#chatbtn').click()")

        if "write" in modes:
            print("-- write only", flush=True)
            o.say(S["w_voice"])
            r = wait(lambda: agent_lines(h), 60)
            check(bool(r), "write: spoken question answered in the chat: %s" % (r[-1][:160] if r else None))
            o.js("document.querySelector('#chatin').value='@Support what is OsMike Mesh, in one sentence?';document.querySelector('#chatform button').click()")
            r = wait(lambda: len(agent_lines(o)) >= 2 and agent_lines(o), 60)
            check(bool(r), "write: chat question answered: %s" % (r[-1][:160] if r else None))
            o.js("document.querySelector('#chatin').value=\"@Support what are Mesh Test Four's open support tickets?\";document.querySelector('#chatform button').click()")
            r = wait(lambda: len(agent_lines(o)) >= 3 and agent_lines(o), 60)
            check(bool(r) and "AS-" not in r[-1], "write: refuses another person's private tickets: %s" % (r[-1][:200] if r else None))
            check((h.energy().get("energy") or 0) < 0.01, "write: the agent never spoke (no audio energy on its track: %s)" % h.energy())
            h.shot(os.path.join(a.shots, "02-write-host-1280.png"))
            o.view(390); time.sleep(0.6); o.shot(os.path.join(a.shots, "03-write-other-390.png")); o.view(1280)

        if "listen" in modes:
            print("-- listen and act", flush=True)
            h.js("document.querySelector('#agentbtn').click()"); time.sleep(0.3)
            h.js("document.querySelector('#agentmenu button[data-mode=\"listen\"]').click()")
            check(wait(lambda: o.agent().get("mode") == "listen", 10), "listen: mode changed (seen by the other person)")
            n0 = len(agent_lines(h))
            o.say(S["l_none"]); time.sleep(14)
            check(len(agent_lines(h)) == n0, "listen: ordinary talk -> no reply")
            h.say(S["l_ticket"])
            r = wait(lambda: len(agent_lines(h)) > n0 and agent_lines(h), 90)
            check(bool(r) and "AS-" in r[-1], "listen: asked for a ticket -> did it and reported: %s" % (r[-1][:200] if r else None))
            h.shot(os.path.join(a.shots, "04-listen-host-1280.png"))

        if "talk" in modes:
            print("-- talk", flush=True)
            h.js("document.querySelector('#agentbtn').click()"); time.sleep(0.3)
            h.js("document.querySelector('#agentmenu button[data-mode=\"talk\"]').click()")
            check(wait(lambda: o.agent().get("mode") == "talk", 10), "talk: mode changed")
            n0 = len(agent_lines(h)); h.js("window.__agentMax=0"); o.js("window.__agentMax=0")
            e0h, e0o = h.energy(), o.energy()
            print("  agent track before:", e0h, flush=True)
            o.say(S["t_voice"])
            r = wait(lambda: len(agent_lines(h)) > n0 and agent_lines(h), 60)
            check(bool(r) and "🔊" in r[-1], "talk: answer in the chat marked as said aloud: %s" % (r[-1][:200] if r else None))
            got = wait(lambda: (h.energy().get("energy", 0) - (e0h.get("energy") or 0) > 0.05) and h.energy(), 40, 0.3)
            if got:
                time.sleep(0.8); h.shot(os.path.join(a.shots, "05-talk-host-speaking-1280.png"))
            time.sleep(8)
            e1h, e1o = h.energy(), o.energy()
            print("  agent track after (host):", e1h, " orb peak:", h.js("window.__agentMax"), flush=True)
            print("  agent track after (other):", e1o, flush=True)
            check(bool(got), "talk: the host's browser RECEIVES the agent's voice (audio energy %.2f -> %.2f, %d bytes)"
                  % (e0h.get("energy") or 0, e1h.get("energy") or 0, e1h.get("bytes") or 0))
            check((e1o.get("energy") or 0) - (e0o.get("energy") or 0) > 0.05, "talk: the other person's browser receives it too (energy %.2f)" % (e1o.get("energy") or 0))

        if "voice" in modes:
            # component proof of the voice path only (used while the brain/GPU is unreachable): Talk mode, then the
            # sidecar is asked directly to say a fixed line; both browsers must RECEIVE it on the agent's track.
            print("-- voice path (direct say)", flush=True)
            h.js("document.querySelector('#agentbtn').click()"); time.sleep(0.3)
            h.js("document.querySelector('#agentmenu button[data-mode=\"talk\"]').click()")
            check(wait(lambda: o.agent().get("mode") == "talk", 10), "voice: mode Talks (seen by the other person)")
            e0h, e0o = h.energy(), o.energy()
            body = json.dumps({"text": "Hello everyone, I am OsMike Support. This is a short voice test.", "lang": "en", "ref": 0})
            cmd = ("docker exec -i mikeos-meetings sh -c 'wget -qO- --header \"X-Agent-Key: $MEETAGENT_KEY\" --header \"Content-Type: application/json\" "
                   "--post-file=/dev/stdin http://mikeos-meetings-agent:8096/rooms/%s/say'") % meeting_id
            print("  say ->", subprocess.run(["ssh", "relay242", cmd], input=body, capture_output=True, text=True, timeout=30).stdout.strip(), flush=True)
            got = wait(lambda: (h.energy().get("energy", 0) - (e0h.get("energy") or 0) > 0.02) and h.energy(), 30, 0.3)
            if got:
                time.sleep(0.6); h.shot(os.path.join(a.shots, "05-talk-host-speaking-1280.png"))
            time.sleep(6)
            e1h, e1o = h.energy(), o.energy()
            print("  agent track host:", e0h, "->", e1h, flush=True)
            print("  agent track other:", e0o, "->", e1o, flush=True)
            check(bool(got), "voice: the host's browser receives the agent's voice (energy %.3f -> %.3f)" % (e0h.get("energy") or 0, e1h.get("energy") or 0))
            check((e1o.get("energy") or 0) - (e0o.get("energy") or 0) > 0.02, "voice: the other person's browser receives it too")

        if "muted" in modes:
            print("-- muted", flush=True)
            h.js("document.querySelector('#agentbtn').click()"); time.sleep(0.3)
            h.js("document.querySelector('#agentmenu button[data-mode=\"muted\"]').click()")
            check(wait(lambda: o.agent().get("mode") == "muted", 10), "muted: mode changed")
            time.sleep(2)
            n0 = len(agent_lines(h))
            o.say(S["m_voice"]); time.sleep(3)
            o.js("document.querySelector('#chatin').value='@Support are you there?';document.querySelector('#chatform button').click()")
            time.sleep(15)
            check(len(agent_lines(h)) == n0, "muted: neither speech nor chat gets a reply")
            h.shot(os.path.join(a.shots, "06-muted-host-1280.png"))

        print("chat seen by the host:", flush=True)
        for l in h.agent().get("chat", []):
            print("   ", l[:220], flush=True)
        h.js("document.querySelector('#endall').hidden=false")
        h.call("Page.navigate", url="about:blank")   # (End for all asks confirm(); the host leaves instead, the meeting ends 45 s later)
        o.call("Page.navigate", url="about:blank")
        if meeting_id and not a.no_notes:
            notes(h, b4, meeting_id, a)
    finally:
        h.close(); o.close()


def notes(h, b4, meeting_id, a):
    if meeting_id:
        print("meeting", meeting_id, flush=True)
        m = None
        for _ in range(60):
            time.sleep(10)
            st, m = b4.api("/api/past/" + meeting_id)
            if st == 200 and m.get("status") in ("done", "failed"):
                break
        check(bool(m) and m.get("status") == "done", "the meeting was transcribed as before: %s lines, status %s" % (len(m.get("transcript") or []), m.get("status")))
        check(any(c.get("agent") for c in m.get("chat") or []), "the chat (with the agent's answers) is kept with the meeting")
        print("transcript:", flush=True)
        for l in m.get("transcript") or []:
            print("    %s: %s" % (l["speaker"], l["text"][:160]), flush=True)
        json.dump(m, open(os.path.join(a.shots, "meeting.json"), "w"), indent=1, ensure_ascii=False)
        h.open("%s/m/%s" % (SITE, meeting_id), ".detail")
        h.shot(os.path.join(a.shots, "07-meeting-notes-1280.png"))
        if not a.keep:
            st, _ = b4.api("/api/past/" + meeting_id, "DELETE")
            check(st == 200, "test meeting deleted")


if __name__ == "__main__":
    main()
    print("RESULT:", "all passed" if not FAILS else "%d failed" % len(FAILS), flush=True)
    sys.exit(1 if FAILS else 0)
