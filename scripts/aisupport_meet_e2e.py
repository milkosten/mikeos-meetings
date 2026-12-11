#!/usr/bin/env python3
"""Live proof: "Start a meeting with OsMike Support" on aisupport.osmike.com (MEETAGENT).

  python3 scripts/aisupport_meet_e2e.py --shots DIR

meshtest4 (on the preview list) sees the button on the aisupport talk page, presses it: a new meetings.osmike.com
meeting opens in a new tab with meshtest4 as host, the invite link + Copy show on the aisupport page, and OsMike
Support joins the meeting by itself (Writes only). meshtest5 joins through the invite link and sees the agent too.
Chromes run headless on r (Playwright image) with
--mute-audio; their microphones are a silent WebAudio stream. Nothing is played aloud.
"""
import argparse, json, os, re, sys, time, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import html as H  # noqa: E402
from live_e2e import Browser, env, SITE, SID  # noqa: E402
from agent_e2e import RChrome, FAKE_MIC, WS, wait, check, FAILS  # noqa: E402

AIS, ACCOUNT = "https://aisupport.osmike.com", "https://account.osmike.com"
AIS_SID = "__Host-aisupport-sid"


def ais_login(user, password):
    b = Browser()
    st, h, _ = b.req(AIS + "/auth/login")
    st, h, body = b.req(h["Location"])
    if st != 302:
        fields = {m.group(1): H.unescape(m.group(2)) for m in re.finditer(r'<input type="hidden" name="([^"]+)" value="([^"]*)"', body)}
        fields.update(email=user, password=password)
        st, h, body = b.req(ACCOUNT + "/oauth/authorize/decision", fields)
    st, h, _ = b.req(h["Location"])
    return b, next(c.value for c in b.jar if c.name == AIS_SID)


class Tab(RChrome):
    """Another tab of the same Chrome (the one the button opened), found through /json."""

    def __init__(self, port, url_part):
        tabs = wait(lambda: [t for t in json.load(urllib.request.urlopen("http://127.0.0.1:%d/json" % port, timeout=3))
                             if t["type"] == "page" and url_part in t.get("url", "")], 20)
        self.port, self.host, self.p = port, "tab", None
        self.ws, self.n = WS(tabs[0]["webSocketDebuggerUrl"]), 0
        self.call("Page.enable")

    def close(self):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", required=True)
    a = ap.parse_args()
    os.makedirs(a.shots, exist_ok=True)
    _, ais4 = ais_login("meshtest4@osmike.com", env("MESHTEST4_PASSWORD"))
    _, ais5 = ais_login("meshtest5@osmike.com", env("MESHTEST5_PASSWORD"))
    m4, m5 = Browser(), Browser()
    m4.req(m4.to_callback("meshtest4@osmike.com", env("MESHTEST4_PASSWORD")))
    m5.req(m5.to_callback("meshtest5@osmike.com", env("MESHTEST5_PASSWORD")))
    check(bool(ais4 and ais5 and m4.sid() and m5.sid()), "meshtest4 + meshtest5 signed in (aisupport + meetings)")
    h, o = RChrome(9461, "host"), RChrome(9462, "other")
    room = None
    try:
        for c, ais, mb in ((h, ais4, m4), (o, ais5, m5)):
            c.call("Network.setCookie", name=AIS_SID, value=ais, url=AIS + "/", secure=True, httpOnly=True, sameSite="Lax", path="/")
            c.call("Network.setCookie", name=SID, value=mb.sid(), url=SITE + "/", secure=True, httpOnly=True, sameSite="Lax", path="/")
            c.call("Browser.grantPermissions", origin=AIS, permissions=["clipboardReadWrite", "clipboardSanitizedWrite"])
            c.view(1280, dark=False)
        h.open(AIS + "/", "#talk")
        check(h.js("!!document.querySelector('#meet-btn')") and "Start a meeting with OsMike Support" in h.js("document.querySelector('#meet-btn').innerText"),
              "meshtest4: the button 'Start a meeting with OsMike Support' is on the talk page")
        h.js("document.querySelector('#meet-btn').scrollIntoView({block:'center'})")
        h.shot(os.path.join(a.shots, "11-aisupport-button-1280.png"))
        # a real mouse click (a user gesture), so the browser lets the button open the new tab like for a person
        x, y = h.js("(() => { const r = document.querySelector('#meet-btn').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
        for ev in ("mousePressed", "mouseReleased"):
            h.call("Input.dispatchMouseEvent", type=ev, x=x, y=y, button="left", clickCount=1)
        link = wait(lambda: h.js("document.querySelector('#meet-result').hidden ? '' : document.querySelector('#meet-link').value"), 20)
        check(bool(link) and link.startswith(SITE + "/r/"), "invite link shown on aisupport: %s" % link)
        room = link.rsplit("/", 1)[1]
        h.js("document.querySelector('#meet-copy').click()"); time.sleep(0.5)
        check(h.js("document.querySelector('#meet-copy').textContent") == "Copied", "Copy button copies the invite link")
        h.js("document.querySelector('#meet-result').scrollIntoView({block:'center'})")
        h.shot(os.path.join(a.shots, "12-aisupport-invite-link-1280.png"))
        t = Tab(9461, "/r/" + room)                     # the meeting the button opened in a new tab
        check(True, "the meeting opened in a new tab: %s" % SITE + "/r/" + room)
        t.view(1280)
        wait(lambda: t.js("!!document.querySelector('#joinf')"), 20)
        t.js(FAKE_MIC)                                  # silent microphone in this tab too (installed before Join)
        check(t.js("document.body.innerText").find("You join as") >= 0, "join screen in the new tab: signed in as the host")
        t.js("document.querySelector('#joinf button[type=submit]').click()")
        check(bool(wait(lambda: t.agent().get("tile"), 40)), "OsMike Support joined the meeting by itself")
        check(bool(wait(lambda: t.agent().get("mode") == "write", 10)), "its mode is Writes only")
        check(t.js("!document.querySelector('#agentbtn').hidden"), "the host has the lifebuoy button to change the mode")
        o.open(link, "#joinf"); o.js("document.querySelector('#joinf button[type=submit]').click()")
        check(bool(wait(lambda: o.agent().get("tile") and o.js("document.querySelectorAll('.tile').length") >= 3, 40)),
              "meshtest5 joined through the invite link and sees the host + OsMike Support")
        t.js("document.querySelector('#chatbtn').click()"); time.sleep(1.5)
        t.shot(os.path.join(a.shots, "13-meeting-opened-with-agent-1280.png"))
        t.js("document.querySelector('#agentbtn').click()"); time.sleep(0.5)
        t.shot(os.path.join(a.shots, "14-host-lifebuoy-menu-1280.png"))
        t.js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
        o.js("document.querySelector('#chatbtn').click()"); o.view(390); time.sleep(1)
        o.shot(os.path.join(a.shots, "15-guest-view-390.png"))
        t.call("Page.navigate", url="about:blank"); o.call("Page.navigate", url="about:blank")
    finally:
        h.close(); o.close()
    if room:   # the test meeting has no speech: it ends as 'no audio' or is transcribed silently; delete it
        for _ in range(12):
            time.sleep(10)
            st, d = m4.api("/api/past")
            ids = [x["id"] for x in d.get("meetings", []) if x.get("room") == room and x.get("status") != "live"]
            if ids:
                for i in ids:
                    m4.api("/api/past/" + i, "DELETE")
                check(True, "test meeting deleted")
                break


if __name__ == "__main__":
    main()
    print("RESULT:", "all passed" if not FAILS else "%d failed" % len(FAILS), flush=True)
    sys.exit(1 if FAILS else 0)
