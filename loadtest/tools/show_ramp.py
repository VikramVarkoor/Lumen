#!/usr/bin/env python3
"""Prints a ramp scenario's per-step numbers (for looking at results while working; the README uses report.py).
   usage: show_ramp.py <result-name> [<result-name> ...]"""
import json, os, sys
R = os.path.join(os.path.dirname(__file__), '..', 'results')
for name in sys.argv[1:]:
    d = json.load(open(f'{R}/{name}.json'))
    m = d['k6']['metrics']
    print(f"\n{name}   colima={d['colima']}")
    print(f"{'step':>7} {'sent':>6} {'dropped':>7} {'fail%':>6} {'ttfb p95':>9} {'p50':>7} {'p95':>7} {'p99':>7} {'max':>7}")
    for k in sorted(m):
        if k.startswith('http_req_duration{scenario:'):
            s = k.split(':')[1].rstrip('}')
            dd, w = m[k], m.get(f'http_req_waiting{{scenario:{s}}}', {})
            n = m.get(f'iterations{{scenario:{s}}}', {}).get('count', 0)
            dr = m.get(f'dropped_iterations{{scenario:{s}}}', {}).get('count', 0)
            fr = m.get(f'http_req_failed{{scenario:{s}}}', {}).get('rate', 0) * 100
            print(f"{s:>7} {n:>6.0f} {dr:>7.0f} {fr:>6.2f} {w.get('p(95)',0):>9.0f} {dd.get('med',0):>7.0f} {dd.get('p(95)',0):>7.0f} {dd.get('p(99)',0):>7.0f} {dd.get('max',0):>7.0f}")
    print('resources:', {k: (v['cpu_peak_pct'], v['mem_peak_mib']) for k, v in d['container_resources'].items()})
