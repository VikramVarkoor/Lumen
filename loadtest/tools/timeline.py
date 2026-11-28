#!/usr/bin/env python3
"""Turns a k6 raw point file (--out json) into a compact timeline in results/<name>.extra.json, then deletes the raw file.
   usage: timeline.py <name> <bucket-seconds> [event-name=unix-seconds ...]"""
import collections, json, os, sys

R = os.path.join(os.path.dirname(__file__), '..', 'results')
name, bucket = sys.argv[1], float(sys.argv[2])
events = dict(a.split('=', 1) for a in sys.argv[3:])
raw = f'{R}/{name}.raw.json'
from datetime import datetime

def ts(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()

rows = []  # (time, status, mode, complete, cut, duration_ms)
dur = {}
resp = []
for line in open(raw):
    try:
        o = json.loads(line)
    except Exception:
        continue
    if o.get('type') != 'Point':
        continue
    m, d = o['metric'], o['data']
    if m == 'lt_resp':
        resp.append((ts(d['time']), d['tags']))
    elif m == 'lt_dur':
        dur.setdefault(round(ts(d['time']), 3), []).append(d['value'])
if not resp:
    sys.exit('no lt_resp points found')
t0 = min(t for t, _ in resp)
buckets = collections.defaultdict(lambda: {'requests': 0, 'ok': 0, 'failed': 0, 'cut_short': 0, 'modes': collections.Counter(), 'statuses': collections.Counter(), 'durations': []})
for t, tags in resp:
    b = buckets[int((t - t0) // bucket)]
    b['requests'] += 1
    b['modes'][tags.get('mode', '?')] += 1
    b['statuses'][tags.get('status', '?')] += 1
    if tags.get('complete') == 'yes' and tags.get('cut') != 'yes':
        b['ok'] += 1
    elif tags.get('cut') == 'yes':
        b['cut_short'] += 1
    else:
        b['failed'] += 1
for t, vals in dur.items():
    k = int((t - t0) // bucket)
    if k in buckets:
        buckets[k]['durations'] += vals

def p(vals, q):
    if not vals:
        return None
    vals = sorted(vals)
    return round(vals[min(len(vals) - 1, int(len(vals) * q))], 1)

timeline = []
for k in sorted(buckets):
    b = buckets[k]
    timeline.append({'t_start_s': k * bucket, 'requests': b['requests'], 'ok': b['ok'], 'failed': b['failed'], 'cut_short': b['cut_short'],
                     'p50_ms': p(b['durations'], .5), 'p95_ms': p(b['durations'], .95), 'modes': dict(b['modes']), 'statuses': dict(b['statuses'])})
out = {'bucket_s': bucket, 'first_request_unix': t0, 'events_s_from_start': {k: round(float(v) - t0, 1) for k, v in events.items()}, 'timeline': timeline}
path = f'{R}/{name}.extra.json'
prev = json.load(open(path)) if os.path.exists(path) else {}
prev.update(out)
json.dump(prev, open(path, 'w'), indent=1)
os.remove(raw)
print(f'saved timeline to results/{name}.extra.json ({len(timeline)} buckets)')
