#!/usr/bin/env python3
"""Summarises Node .cpuprofile files: where did the process spend its CPU time (self time, idle excluded)?
   usage: profsummary.py <dir with .cpuprofile files> <out.json>    (uses the biggest file = the busy replica)"""
import collections, glob, json, os, re, sys

d, out = sys.argv[1], sys.argv[2]
files = sorted(glob.glob(os.path.join(d, '*.cpuprofile')), key=os.path.getsize, reverse=True)
if not files:
    sys.exit('no .cpuprofile found (did the app stop gracefully?)')
prof = json.load(open(files[0]))
nodes = {n['id']: n for n in prof['nodes']}
self_us = collections.Counter()
for sample, delta in zip(prof['samples'], prof['timeDeltas']):
    self_us[sample] += delta
total = sum(self_us.values())


def category(cf):
    url, fn = cf.get('url', ''), cf.get('functionName', '')
    if fn in ('(idle)',):
        return None
    if fn == '(garbage collector)':
        return 'garbage collection'
    if fn in ('(program)', '(root)'):
        return 'native / runtime internals (program)'
    m = re.search(r'node_modules/((?:@[^/]+/)?[^/]+)', url)
    if m:
        return f'node_modules/{m.group(1)}'
    if url.startswith('node:'):
        return 'node internals (' + url.split(':', 1)[1].split('/')[0] + ')'
    if '/.next/server/' in url or '/app/' in url or url.endswith('server.js'):
        return 'Lumen app code (bundled routes + lib)'
    return 'other: ' + (url.rsplit('/', 1)[-1] or fn or 'unknown')[:40]


cats, funcs = collections.Counter(), collections.Counter()
for nid, us in self_us.items():
    cf = nodes[nid]['callFrame']
    c = category(cf)
    if c is None:
        continue
    cats[c] += us
    funcs[(cf.get('functionName') or '(anonymous)', os.path.basename(cf.get('url', '')) + ':' + str(cf.get('lineNumber', 0) + 1))] += us
busy = sum(cats.values())
idle = total - busy
res = {
    'profile_file': os.path.basename(files[0]),
    'profiled_seconds': round(total / 1e6, 1),
    'busy_seconds': round(busy / 1e6, 1),
    'idle_pct_of_wall': round(100 * idle / total, 1) if total else None,
    'by_category_pct_of_busy': [{'category': k, 'pct': round(100 * v / busy, 1), 'ms': round(v / 1000)} for k, v in cats.most_common(14)],
    'top_functions_pct_of_busy': [{'function': f'{k[0]}  ({k[1]})', 'pct': round(100 * v / busy, 1)} for k, v in funcs.most_common(18)],
}
json.dump(res, open(out, 'w'), indent=1)
print(json.dumps(res, indent=1))
