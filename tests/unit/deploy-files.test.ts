import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parse } from 'yaml'

const root = join(__dirname, '..', '..')
const read = (f: string) => readFileSync(join(root, f), 'utf8')
const compose = parse(read('deploy/docker-compose.prod.yml'), { merge: true }) as any
const nginx = read('deploy/nginx/default.conf.template')
const deploySh = read('deploy/deploy.sh')

describe('the containers on the instance', () => {
  it('only nginx publishes a port; Redis and the app are reachable only on the private network', () => {
    for (const [name, s] of Object.entries<any>(compose.services)) {
      if (name === 'nginx') expect(s.ports).toHaveLength(1)
      else expect(s.ports, `${name} publishes a port`).toBeUndefined()
    }
  })
  it('Redis needs a password and keeps its counters on disk', () => {
    const cmd = compose.services.redis.command.join(' ')
    expect(cmd).toContain('--requirepass')
    expect(cmd).toContain('--appendonly yes')
    expect(cmd).toMatch(/volatile-lru/)
  })
  it.each(['app-blue', 'app-green'])('%s runs with a read-only filesystem, no capabilities, no privilege escalation and limits', (n) => {
    const s = compose.services[n]
    expect(s.read_only).toBe(true)
    expect(s.cap_drop).toEqual(['ALL'])
    expect(s.security_opt).toContain('no-new-privileges:true')
    expect(s.mem_limit).toBeTruthy()
    expect(s.pids_limit).toBeGreaterThan(0)
    expect(s.stop_grace_period).toBe('55s')
  })
  it('nothing is privileged, shares the host network or mounts the Docker socket', () => {
    const text = read('deploy/docker-compose.prod.yml')
    expect(text).not.toMatch(/privileged:\s*true|network_mode:\s*host|docker\.sock|pid:\s*host/)
  })
  it('logs are rotated on the instance (no cloud log bill, no unbounded disk growth)', () => {
    for (const s of Object.values<any>(compose.services)) expect(s.logging).toBeDefined()
    expect(read('deploy/docker-compose.prod.yml')).toMatch(/max-size: "10m"/)
  })
  it('the drain grace period leaves room inside the stop timeout', () => {
    const grace = Number(/DRAIN_GRACE_MS=(\d+)/.exec(read('deploy/app.defaults.env'))![1])
    expect(grace + 3000).toBeLessThan(55_000)
  })
})

describe('nginx in front of the app', () => {
  it('cuts off big bodies and slow clients before the app sees them', () => {
    expect(nginx).toMatch(/client_max_body_size 64k/)
    expect(nginx).toMatch(/client_header_timeout 10s/)
    expect(nginx).toMatch(/client_body_timeout 10s/)
    expect(nginx).toMatch(/limit_conn all_conns/)
  })
  it('limits one visitor to a small share of the connections, counted by the address CloudFront appends', () => {
    const total = Number(/limit_conn all_conns (\d+);/.exec(nginx)![1])
    const each = Number(/limit_conn per_visitor (\d+);/.exec(nginx)![1])
    expect(each * 10).toBeLessThanOrEqual(total)
    expect(nginx).toMatch(/limit_conn_zone \$visitor_addr zone=per_visitor/)
    // the LAST entry of X-Forwarded-For (the anchor is the point: earlier entries are typed by the client)
    const pattern = /"~(.+)"\s+\$last_hop;/.exec(nginx)![1]
    const re = new RegExp(pattern)
    const last = (v: string) => re.exec(v)?.groups?.last_hop
    expect(last('203.0.113.9')).toBe('203.0.113.9')
    expect(last('1.1.1.1, 8.8.8.8,203.0.113.9')).toBe('203.0.113.9')
    expect(last('2001:db8::1, 2001:db8::2')).toBe('2001:db8::2')
    expect(nginx).toMatch(/default\s+\$remote_addr;/)
  })
  it('refuses any request that did not come through CloudFront (the origin secret header)', () => {
    expect(nginx).toMatch(/if \(\$http_x_origin_verify != "\$\{ORIGIN_VERIFY_SECRET\}"\) \{ return 403; \}/)
  })
  it('does not pass the origin secret on to the app', () => {
    expect(nginx).toMatch(/proxy_set_header X-Origin-Verify ""/)
  })
  it('does not buffer streamed answers and keeps no access log (it would hold visitors\' addresses)', () => {
    expect(nginx).toMatch(/proxy_buffering off/)
    expect(nginx).toMatch(/access_log off/)
    expect(nginx).toMatch(/server_tokens off/)
  })
  it('appends the client address so the app can count from the right (CloudFront, nginx, app)', () => {
    expect(nginx).toMatch(/proxy_add_x_forwarded_for/)
    expect(read('deploy/app.defaults.env')).toMatch(/^TRUSTED_PROXY_HOPS=2$/m)
  })
})

describe('public-deployment settings', () => {
  const defaults = read('deploy/app.defaults.env')
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(defaults)?.[1]
  it('stranger-proofing is switched on', () => {
    expect(get('ALLOW_CACHE_BYPASS')).toBe('0')
    expect(Number(get('GLOBAL_DAILY_QUERY_CAP'))).toBeGreaterThan(0)
    expect(Number(get('IP_DAILY_QUERY_CAP'))).toBeGreaterThan(0)
    expect(Number(get('GLOBAL_QUERIES_PER_MINUTE'))).toBeGreaterThan(0)
    expect(Number(get('MAX_STREAMS_PER_IP'))).toBeGreaterThan(0)
    expect(Number(get('MAX_STREAMS_GLOBAL'))).toBeGreaterThan(0)
    expect(Number(get('UPSTREAM_MAX_CONCURRENT'))).toBeLessThanOrEqual(4)
  })
  it('mock mode is never enabled, and no secret is in the defaults file', () => {
    const settings = defaults.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).join('\n') // (comments may mention them)
    expect(settings).not.toMatch(/MOCK_UPSTREAM|ALLOW_MOCK_UPSTREAM/)
    expect(settings).not.toMatch(/KEY=|TOKEN=|SECRET=|PASSWORD=/)
  })
})

describe('deploy.sh', () => {
  it('stops on the first error and never traces its own commands (a trace would print secrets)', () => {
    expect(deploySh).toMatch(/^set -euo pipefail$/m)
    expect(deploySh).not.toMatch(/set -x|bash -x|set -o xtrace/)
  })
  it('never prints a secret: a cat of any env file always writes into another file, and secret values are only echoed into files', () => {
    for (const line of deploySh.split('\n')) {
      if (/\bcat\b/.test(line) && /\.env|secrets/.test(line) && !line.trim().startsWith('#')) expect(line, line).toMatch(/>>?\s*"?\$/)
      if (/\becho\b[^\n]*\$\{?(redis_pw|origin|secret)\b/.test(line)) expect(line, line).toMatch(/>>?\s*"?\$|\)\s*>|^\s*echo "[A-Z_]+=\$/)
    }
    expect(deploySh).not.toMatch(/printf[^\n]*\$(redis_pw|origin|secret)[^\n]*\|\s*tee\b/)
  })
  it('switches traffic only after the new container is healthy, and stops the old one only after the switch worked', () => {
    const sw = deploySh.slice(deploySh.indexOf('switch_to()'))
    const order = ['start_color', 'wait_healthy', 'point_nginx_at', 'via_nginx_ok', 'save_state', 'drain_and_remove']
    const at = order.map((o) => sw.indexOf(o))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at.every((x) => x > -1)).toBe(true)
  })
  it('validates the image tag before using it', () => {
    expect(deploySh).toMatch(/\^\[A-Za-z0-9_\.-\]\{1,128\}\$/)
  })
  it('writes its env files readable by root only', () => {
    expect(deploySh).toMatch(/umask 077/)
    expect(deploySh).toMatch(/chmod 600 "\$APP_HOME\/app\.env"/)
  })
})
