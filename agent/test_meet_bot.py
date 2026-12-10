"""Sidecar unit tests (run in the image: docker run --rm -e MEETAGENT_KEY=x mikeos-meetings-agent python -m unittest -v test_meet_bot)."""
import asyncio, unittest
import numpy as np
import meet_bot as B

SR = 16000


def tone(secs, amp=8000, f=220):
    t = np.arange(int(SR * secs)) / SR
    return (np.sin(2 * np.pi * f * t) * amp).astype(np.int16)


def feed(v, x):
    out = []
    for i in range(len(x) // 160):
        u = v.feed(x[i * 160:(i + 1) * 160])
        if u is not None:
            out.append(len(u) / SR)
    return out


class VadTest(unittest.TestCase):
    def test_one_utterance_with_preroll_and_tail(self):
        x = np.concatenate([np.zeros(SR, np.int16), tone(1.5), np.zeros(SR, np.int16)])
        out = feed(B.Vad(), x)
        self.assertEqual(len(out), 1)
        self.assertTrue(1.5 < out[0] < 2.8, out)

    def test_pause_splits_two_utterances(self):
        x = np.concatenate([tone(1.0), np.zeros(int(SR * 1.2), np.int16), tone(1.0), np.zeros(SR, np.int16)])
        self.assertEqual(len(feed(B.Vad(), x)), 2)

    def test_clicks_are_not_speech(self):
        x = np.concatenate([tone(0.05), np.zeros(SR, np.int16), tone(0.1), np.zeros(SR, np.int16)])
        self.assertEqual(feed(B.Vad(), x), [])

    def test_long_speech_is_cut(self):
        out = feed(B.Vad(), np.concatenate([tone(B.MAX_S + 4), np.zeros(SR, np.int16)]))
        self.assertTrue(out and abs(out[0] - B.MAX_S) < 0.05, out)

    def test_quiet_room_noise_is_not_speech(self):
        rng = np.random.default_rng(1)
        self.assertEqual(feed(B.Vad(), (rng.standard_normal(SR * 3) * 30).astype(np.int16)), [])


class HttpTest(unittest.TestCase):
    def test_key_and_validation(self):
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            B.KEY = "k"
            c = TestClient(TestServer(B.make_app()))
            await c.start_server()
            try:
                r = await c.post("/rooms", json={"meeting": "abcdefgh", "mode": "write", "url": "wss://x", "token": "t"})
                self.assertEqual(r.status, 401)
                r = await c.post("/rooms", json={"meeting": "../etc", "mode": "write", "url": "wss://x", "token": "t"}, headers={"X-Agent-Key": "k"})
                self.assertEqual(r.status, 400)
                r = await c.post("/rooms", json={"meeting": "abcdefgh", "mode": "shout", "url": "wss://x", "token": "t"}, headers={"X-Agent-Key": "k"})
                self.assertEqual(r.status, 400)
                r = await c.post("/rooms/abcdefgh/say", json={"text": "hi"}, headers={"X-Agent-Key": "k"})
                self.assertEqual(r.status, 404)
                r = await c.get("/healthz")
                self.assertEqual((await r.json())["rooms"], 0)
            finally:
                await c.close()
        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
