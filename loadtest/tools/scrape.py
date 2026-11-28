#!/usr/bin/env python3
"""Reads /api/metrics from both replicas (published on 127.0.0.1:3401 and :3402) and saves the numbers as JSON.
   usage: scrape.py out.json     (a replica that is down is saved as {})"""
import json, sys, urllib.request

TOKEN = 'loadtest-token'
PORTS = {'app1': 3401, 'app2': 3402}


def scrape(port):
    req = urllib.request.Request(f'http://127.0.0.1:{port}/api/metrics', headers={'Authorization': f'Bearer {TOKEN}'})
    try:
        text = urllib.request.urlopen(req, timeout=5).read().decode()
    except Exception:
        return {}
    out = {}
    for line in text.splitlines():
        if not line or line.startswith('#'):
            continue
        key, _, val = line.rpartition(' ')
        out[key] = float(val)
    return out


def scrape_all():
    return {name: scrape(port) for name, port in PORTS.items()}


if __name__ == '__main__':
    json.dump(scrape_all(), open(sys.argv[1], 'w'))
