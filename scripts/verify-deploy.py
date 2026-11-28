#!/usr/bin/env python3
"""Checks a deployed Lumen from the outside, over the public HTTPS address. Costs no model quota.

   usage: verify-deploy.py <https://address> [--health-only]

  1. /api/health answers 200 with status "ok" (retried for up to two minutes: a deploy may still be settling)
  2. the page carries the security headers, and no CORS header
  3. /api/health/stream really STREAMS: the first tick arrives at once and the ticks are spread over time.
     A proxy or CDN that buffers the response would deliver everything at the end, and this fails.
  4. cheap abuse checks: malformed JSON, an oversized body, the metrics endpoint without its token
Exits non-zero if any check fails.
"""
import http.client, json, ssl, sys, time, urllib.parse

base = sys.argv[1].rstrip('/') if len(sys.argv) > 1 else sys.exit(__doc__)
health_only = '--health-only' in sys.argv
u = urllib.parse.urlparse(base)
fails = 0


def conn():
    c = http.client.HTTPSConnection(u.netloc, timeout=20, context=ssl.create_default_context()) if u.scheme == 'https' else http.client.HTTPConnection(u.netloc, timeout=20)
    return c


def call(method, path, body=None, headers=None):
    c = conn()
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse()
    data = r.read()
    out = (r.status, {k.lower(): v for k, v in r.getheaders()}, data)
    c.close()
    return out


def check(ok, text):
    global fails
    print(('  PASS  ' if ok else '  FAIL  ') + text)
    if not ok:
        fails += 1


print(f'verifying {base}')
# 1. health, with retries
ok = False
for attempt in range(24):
    try:
        status, h, data = call('GET', '/api/health')
        if status == 200 and json.loads(data).get('status') == 'ok':
            ok = True
            break
    except Exception as e:
        status = f'error: {type(e).__name__}'
    time.sleep(5)
check(ok, f'/api/health answers 200 with status ok (attempt {attempt + 1}, last status {status})')
if health_only:
    sys.exit(0 if ok else 1)

# 2. headers
status, h, _ = call('GET', '/')
check(status == 200, f'the home page answers 200 (got {status})')
check('max-age=' in h.get('strict-transport-security', ''), 'Strict-Transport-Security is set')
check(h.get('x-content-type-options') == 'nosniff', 'X-Content-Type-Options: nosniff')
check(h.get('x-frame-options', '').upper() == 'DENY', 'X-Frame-Options: DENY')
csp = h.get('content-security-policy', '')
script = next((d for d in csp.split('; ') if d.startswith('script-src')), '')
check("'nonce-" in script and "'unsafe-inline'" not in script and "'unsafe-eval'" not in script, 'the Content-Security-Policy allows scripts only by nonce (no unsafe-inline, no unsafe-eval)')
check('access-control-allow-origin' not in h, 'no CORS header is sent')
check('x-powered-by' not in h, 'the framework is not announced (no X-Powered-By)')

# 3. streaming
c = conn()
c.request('GET', '/api/health/stream?seconds=4&intervalMs=500')
t0 = time.time()
r = c.getresponse()
ticks, done, buf = [], False, b''
while True:
    chunk = r.read1(4096) if hasattr(r, 'read1') else r.read(1)
    if not chunk:
        break
    now = time.time() - t0
    buf += chunk
    while b'\n\n' in buf:
        frame, buf = buf.split(b'\n\n', 1)
        if frame.startswith(b'data: '):
            ev = json.loads(frame[6:])
            if ev.get('type') == 'tick':
                ticks.append(now)
            elif ev.get('type') == 'done':
                done = True
c.close()
spread = (ticks[-1] - ticks[0]) if len(ticks) > 1 else 0
check(r.status == 200 and 'text/event-stream' in r.getheader('content-type', ''), 'the stream endpoint answers with text/event-stream')
check(bool(ticks) and ticks[0] < 3.0, f'the first tick arrives at once ({ticks[0]:.2f}s)' if ticks else 'the first tick arrives at once (no tick received)')
check(len(ticks) >= 6, f'at least 6 ticks arrive ({len(ticks)})')
check(spread >= 2.0, f'the ticks are spread over {spread:.1f}s, not delivered all at the end (a buffering proxy would fail this)')
check(done, 'the stream ends with a done event')

# 4. cheap abuse checks
status, _, _ = call('POST', '/api/query', body=b'{ not json', headers={'content-type': 'application/json'})
check(status == 400, f'malformed JSON is refused with 400 (got {status})')
status, _, _ = call('POST', '/api/query', body=b'x' * 200_000, headers={'content-type': 'application/json'})
check(status in (400, 413), f'a 200 KB body is refused (got {status})')
status, _, _ = call('GET', '/api/metrics')
check(status in (401, 503), f'metrics are not public (got {status})')

print('ALL CHECKS PASSED' if not fails else f'{fails} CHECK(S) FAILED')
sys.exit(1 if fails else 0)
