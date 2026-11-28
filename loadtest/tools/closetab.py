#!/usr/bin/env python3
"""The closed-tab check, through whatever sits in front of the app.
Opens N real connections, starts a query on each, waits until the answer is streaming, then closes them all at
once (exactly what closing a browser tab does). Then watches both replicas' /api/metrics to see how long the app
takes to notice: open streams must fall to 0 and every client must be counted as gone.
   usage: closetab.py <result-name> <host:port> [N]
Writes results/<name>.extra.json (results/<name>.json is built from it by finalize.py)."""
import json, os, socket, sys, time, uuid

sys.path.insert(0, os.path.dirname(__file__))
import scrape  # noqa: E402

R = os.path.join(os.path.dirname(__file__), '..', 'results')
name, target = sys.argv[1], sys.argv[2]
n = int(sys.argv[3]) if len(sys.argv) > 3 else 30
host, port = target.split(':')
port = int(port)
run = uuid.uuid4().hex[:8]


def totals(snap):
    g = lambda k: sum(rep.get(k, 0.0) for rep in snap.values())  # noqa: E731
    return {
        'inflight': g('lumen_inflight_streams'),
        'disconnects': g('lumen_client_disconnects_total'),
        'aborted': g('lumen_requests_total{outcome="aborted"}'),
        'ok': g('lumen_requests_total{outcome="ok"}'),
        'stored': g('lumen_cache_total{result="stored"}'),
    }


before = totals(scrape.scrape_all())
socks = []
for i in range(n):
    body = json.dumps({'query': f'closetab {run} {i}', 'selectedModels': ['claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash']}).encode()
    s = socket.create_connection((host, port), timeout=10)
    s.sendall((f'POST /api/query HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nX-Mock-User: ct{i}\r\n'
               f'X-Forwarded-For: 10.9.{i // 250}.{i % 250 + 1}\r\nContent-Length: {len(body)}\r\n\r\n').encode() + body)
    socks.append(s)

# Wait until every connection has received the first bytes of its answer (the stream is live).
streaming = 0
deadline = time.time() + 10
for s in socks:
    s.settimeout(max(0.1, deadline - time.time()))
    try:
        if s.recv(1):
            streaming += 1
    except Exception:
        pass
time.sleep(0.3)  # let the stream get going properly
mid = totals(scrape.scrape_all())

t_close = time.time()
for s in socks:
    try:
        s.shutdown(socket.SHUT_RDWR)
    except Exception:
        pass
    s.close()

zero_after = None
counted_after = None
last = mid
while time.time() - t_close < 12:
    last = totals(scrape.scrape_all())
    dt = round((time.time() - t_close) * 1000)
    if counted_after is None and last['disconnects'] - before['disconnects'] >= streaming:
        counted_after = dt
    if last['inflight'] == 0:
        zero_after = dt
        break
    time.sleep(0.025)
time.sleep(1.0)
final = totals(scrape.scrape_all())

out = {
    'target': target,
    'connections_opened': n,
    'streams_live_when_closed': streaming,
    'open_streams_just_before_close': mid['inflight'],
    'open_streams_after': final['inflight'],
    'client_disconnects_counted': final['disconnects'] - before['disconnects'],
    'ms_until_app_noticed_all_disconnects': counted_after,
    'ms_until_open_streams_reached_zero': zero_after,
    'answers_that_ran_to_the_end_anyway': final['ok'] - before['ok'],
    'answers_stored_in_cache': final['stored'] - before['stored'],
    'requests_ended_as_aborted': final['aborted'] - before['aborted'],
}
path = f'{R}/{name}.extra.json'
prev = json.load(open(path)) if os.path.exists(path) else {}
prev.update(out)
json.dump(prev, open(path, 'w'), indent=1)
print(json.dumps(out, indent=1))
