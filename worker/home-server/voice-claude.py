#!/usr/bin/env python3
"""Voice search's understanding on a Mac at home: Claude Code, signed in with the user's own Claude plan.

The stick posts what was heard (POST /understand, its X-Play-Token, {"text": ...}) and gets voice-prompt.json's
answer back: what was asked and the films it may be, each with its confidence; the stick passes that to the worker's
/voice/find. One `claude -p` is always started ahead, waiting for its request (stream-json on stdin): an answer takes
~2 s instead of ~7 s. Each answers once (no conversation builds up) and the next starts meanwhile; one left waiting is
replaced every 30 minutes (today's date in the prompt, the sign-in fresh). Not answering (502: the plan's limit, a
timeout) is fine: the worker then reads the text with a free model.

POST /note (lampa-native's Did you know, The ending, explained and the parents' note): film_notes.py, beside this.
POST /ask (lampa-native's Ask about this moment, the film paused): ask.py, beside this file.


launchd runs it in the user's session (voice-claude.plist): Claude Code's sign-in is in the login keychain, which
SSH sessions can't open. Python 3.9, standard library only. Port 8790, on the Mac's home-network address only.

Plain http on that network, so no request carries a password: the app sends X-Home-Time (milliseconds) and X-Home-Sig =
HMAC-SHA256(play token, "home\n" + time + "\n" + body) (Voice.homeAuth). A request is taken within 60 s of its time
and once (a signature seen is refused): what a neighbour sniffs can't be sent again, nor changed (the body is in it).
Two understandings and two asks at a time; more get 429.
Files in ~/lampa-intros: this, film_notes.py, ask.py, voice-prompt.json; ~/.lampa-intros: play_token (the TV's, never printed), voice.log.

"""
import hashlib
import hmac
import json
import os
import subprocess
import threading
import time
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I (the tests') leaves it out
import film_notes  # noqa: E402
import ask  # noqa: E402

TOKEN = os.path.expanduser('~/.lampa-intros/play_token')
CLAUDE = os.path.expanduser('~/.local/bin/claude')
MODEL = 'sonnet'  # 12/12 in the test of 2026-10-31 as Opus, ~2 s warm against Opus's 4.5 s
FRESH_S = 1800
WAIT_S = 25  # then the stick's fallback
PORT = 8790
WINDOW_S = 60  # a request's time may be this far from ours
SOCKET_S = 10  # a client has this long for each read: a slow one can't hold a thread
UNDERSTANDING = 2  # at once
ASKING = 2  # at once


def lan_address():
    """The Mac's address on the home network (the one its route to the internet uses; no packet is sent), waiting for
    the network a minute after a boot; exits when there is none, launchd starts it again."""
    for _ in range(30):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(('192.0.2.1', 9))  # TEST-NET: only picks the route
                return s.getsockname()[0]
        except OSError:
            time.sleep(2)
    sys.exit('no network address')


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


def prompt():
    with open(os.path.join(HERE, 'voice-prompt.json'), encoding='utf-8') as f:
        return '\n'.join(json.load(f)['system']).replace('{today}', time.strftime('%Y-%m-%d'))


def start(system=None, model=MODEL):
    p = subprocess.Popen([CLAUDE, '-p', '--model', model, '--input-format', 'stream-json', '--output-format',
                          'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
                          '--no-session-persistence', '--system-prompt', system or prompt()],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                         cwd='/tmp')
    return p, time.time()


def stop(p):
    p.kill()
    p.wait()


lock = threading.Lock()
spare = None  # (process, started)


def take():
    """The waiting process, and the next one started."""
    global spare
    with lock:
        if spare is None or spare[0].poll() is not None:
            spare = start()  # it died (or the first request): this one answers cold
        p, spare = spare[0], start()
    return p


def refresh():
    global spare
    while True:
        time.sleep(60)
        with lock:
            if spare and time.time() - spare[1] > FRESH_S:
                stop(spare[0])
                spare = start()


def converse(p, content, seconds):
    """What Claude p answers to content (text, or content blocks), None when it failed or took longer; p ends."""
    timer = threading.Timer(seconds, p.kill)
    timer.start()
    try:
        p.stdin.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': content}}) + '\n')
        p.stdin.flush()
        for line in p.stdout:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get('type') == 'result':
                r = o.get('result') or ''
                if o.get('is_error') or not r:
                    log('claude:', r[:200])
                    return None
                return r
        return None  # killed: too slow
    finally:
        timer.cancel()
        stop(p)


def understand(text, taste=''):
    """taste: the worker's /voice/taste text, sent by the stick (voice-prompt.json says how it is read)."""
    if taste:
        text = f'{text}\n\nAbout the viewer:\n{taste[:6000]}'
    r = converse(take(), text, WAIT_S)
    if r is None:
        return None
    if '{' not in r:
        log('claude:', r[:200])
        return None
    return json.loads(r[r.index('{'):r.rindex('}') + 1])


seen = {}  # signature -> when it stops counting
seen_lock = threading.Lock()
understanding = threading.Semaphore(UNDERSTANDING)
asking = threading.Semaphore(ASKING)


def signed(token, when, body):
    return hmac.new(token.encode(), b'home\n' + when.encode() + b'\n' + body, hashlib.sha256).hexdigest()


def allowed(token, headers, body, now=None):
    """The request is the app's, recent, and not sent before (the signature is single use for the window)."""
    now = time.time() if now is None else now
    when = headers.get('X-Home-Time', '')
    sig = headers.get('X-Home-Sig', '')
    if not when.isdigit() or abs(now * 1000 - int(when)) > WINDOW_S * 1000:
        return False
    if not hmac.compare_digest(sig.encode(), signed(token, when, body).encode()):
        return False
    with seen_lock:
        for k in [k for k, until in seen.items() if until < now]:
            del seen[k]
        if sig in seen:
            return False
        seen[sig] = now + 2 * WINDOW_S
    return True


class Handler(BaseHTTPRequestHandler):
    timeout = SOCKET_S

    def do_POST(self):
        try:
            limit = {'/understand': 32768, '/note': 4096, '/ask': ask.BODY}.get(self.path)

            n = int(self.headers.get('Content-Length') or 0)
            if limit is None or not 0 <= n <= limit:
                return self.answer(403 if limit is None else 413, {'error': 'Forbidden.' if limit is None else 'Too large.'})
            body = self.rfile.read(n)
            with open(TOKEN, encoding='utf-8') as f:
                token = f.read().strip()
            if not allowed(token, self.headers, body):
                return self.answer(403, {'error': 'Forbidden.'})
            if self.path == '/note':
                return film_notes.handle(json.loads(body or b'{}'), self.answer)
            if self.path == '/ask':
                o = json.loads(body or b'{}')
                if not ask.clean(o.get('question'), 300):
                    return self.answer(400, {'error': 'No question.'})
                if not asking.acquire(blocking=False):
                    return self.answer(429, {'error': 'Busy.'})
                try:
                    got = ask.answer(o, lambda system, model: start(system, model)[0], converse, log)
                finally:
                    asking.release()
                return self.answer(200 if got else 502, got or {'error': 'No answer.'})
            o = json.loads(body or b'{}')
            text = str(o.get('text', '')).strip()[:1000]  # a theme's "Not: ..." list makes it longer than speech
            if not text:
                return self.answer(400, {'error': 'No text.'})
            if not understanding.acquire(blocking=False):
                return self.answer(429, {'error': 'Busy.'})
            try:
                t = time.time()
                got = understand(text, str(o.get('taste') or ''))
            finally:
                understanding.release()
            log(f'{time.time() - t:.1f} s', repr(text), '->', json.dumps(got, ensure_ascii=False)[:300])
            self.answer(200 if got else 502, got or {'error': 'Not understood.'})
        except Exception as e:  # the stick falls back to the worker's model
            log('failed:', e)
            self.answer(502, {'error': 'Failed.'})

    def answer(self, code, o):
        body = json.dumps(o, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == '__main__':
    # LAMPA_BIND (the address HOME_SERVER names, set in the plist) when a VPN owns the default route and lan_address()
    # would pick it. Bound before the warm Claude starts; after a boot the address may come a minute late
    where = os.environ.get('LAMPA_BIND') or lan_address()
    for _ in range(30):
        try:
            server = ThreadingHTTPServer((where, PORT), Handler)
            break
        except OSError:
            time.sleep(2)
    else:
        sys.exit(f'can\'t listen on {where}:{PORT}')
    spare = start()
    threading.Thread(target=refresh, daemon=True).start()
    log(f'listening on {where}:{PORT},', MODEL)
    server.serve_forever()
