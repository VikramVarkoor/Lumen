#!/usr/bin/env python3
"""Merges one scenario's raw files into results/<name>.json:
   <name>.k6.json (k6 summary) + <name>.m0/m1.json (replica metrics) + <name>.stats.csv (docker stats).
   usage: finalize.py <name>"""
import csv, json, os, sys, collections

R = os.path.join(os.path.dirname(__file__), '..', 'results')


def load(path, default=None):
    try:
        return json.load(open(path))
    except Exception:
        return default


def deltas(before, after):
    out = {}
    for rep in ('app1', 'app2'):
        b, a = (before or {}).get(rep, {}), (after or {}).get(rep, {})
        out[rep] = {k: a[k] - b.get(k, 0.0) for k in a if k.startswith(('lumen_requests_total', 'lumen_cache_total', 'lumen_singleflight_total', 'lumen_ratelimit_total', 'lumen_client_disconnects_total', 'lumen_redis_breaker_open_total', 'lumen_request_duration_ms_count'))}
        out[rep]['gauges_after'] = {k: a[k] for k in a if k in ('lumen_inflight_streams', 'lumen_singleflight_waiting', 'lumen_draining')}
    return out


def mem_mib(s):
    used = s.split('/')[0].strip()
    num = float(''.join(c for c in used if c.isdigit() or c == '.'))
    return num * (1024 if 'GiB' in used else 1 if 'MiB' in used else 1 / 1024 if 'KiB' in used else 1)


def stats(path):
    peaks = collections.defaultdict(lambda: {'_series': [], 'cpu_peak_pct': 0.0, 'cpu_avg_pct': 0.0, 'mem_peak_mib': 0.0, 'samples': 0, 'mem_first_mib': None, 'mem_last_mib': None})
    try:
        for ts, name, cpu, mem in csv.reader(open(path)):
            c = float(cpu.strip('%'))
            m = mem_mib(mem)
            short = name.replace('lumen-loadtest-', '')
            short = 'k6' if short.startswith('k6') else short[:-2] if short.endswith('-1') else short
            p = peaks[short]
            p['cpu_peak_pct'] = max(p['cpu_peak_pct'], c)
            p['cpu_avg_pct'] += c
            p['mem_peak_mib'] = max(p['mem_peak_mib'], m)
            p['samples'] += 1
            p['_series'].append(c)
            p['mem_first_mib'] = p['mem_first_mib'] if p['mem_first_mib'] is not None else m
            p['mem_last_mib'] = m
    except FileNotFoundError:
        return {}
    for p in peaks.values():
        p['cpu_avg_pct'] = round(p['cpu_avg_pct'] / max(p['samples'], 1), 1)
        series = p.pop('_series')
        mid = series[int(len(series) * 0.25): int(len(series) * 0.85)] or series  # skip warm-up and the tail
        p['cpu_steady_avg_pct'] = round(sum(mid) / len(mid), 1) if mid else None
    return dict(peaks)


def main(name):
    k6 = load(f'{R}/{name}.k6.json', {})
    out = {
        'name': name,
        'colima': (load(f'{R}/env.json', {}) or {}).get('colima'),
        'env': load(f'{R}/env.json', {}),
        'k6': k6,
        'replica_metric_deltas': deltas(load(f'{R}/{name}.m0.json'), load(f'{R}/{name}.m1.json')),
        'container_resources': stats(f'{R}/{name}.stats.csv'),
        'extra': load(f'{R}/{name}.extra.json', {}),
    }
    json.dump(out, open(f'{R}/{name}.json', 'w'), indent=1)
    print(f'saved results/{name}.json')


if __name__ == '__main__':
    main(sys.argv[1])
