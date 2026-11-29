import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { parse } from 'yaml'

const dir = join(__dirname, '..', '..', '.github', 'workflows')
const files = readdirSync(dir).filter((f) => f.endsWith('.yml'))
const text = (f: string) => readFileSync(join(dir, f), 'utf8')
const wf = (f: string) => parse(text(f)) as any
const steps = (w: any) => Object.values(w.jobs).flatMap((j: any) => j.steps ?? []) as any[]
const runScripts = (w: any) => steps(w).map((s) => String(s.run ?? '')).join('\n')

describe.each(files)('GitHub Actions workflow %s', (f) => {
  it('pins every third-party action to a full commit hash (a tag can be moved by its owner; a hash cannot)', () => {
    const uses = [...text(f).matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)]
    expect(uses.length).toBeGreaterThan(0)
    for (const [, ref, rest] of uses) {
      if (ref.startsWith('./')) continue
      expect(ref, `${ref} is not pinned`).toMatch(/@[0-9a-f]{40}$/)
      expect(rest, `${ref} has no version comment`).toMatch(/#\s*v\d/)
    }
  })
  it('never uses pull_request_target (which would give a fork\'s code a token)', () => {
    expect(text(f)).not.toMatch(/pull_request_target/)
  })
  it('sets minimal default permissions: read the repository, nothing else', () => {
    expect(wf(f).permissions).toEqual({ contents: 'read' })
  })
  it('does not leave the checkout token on disk for later steps', () => {
    for (const s of steps(wf(f))) if (String(s.uses ?? '').startsWith('actions/checkout')) expect(s.with?.['persist-credentials']).toBe(false)
  })
  it('never puts attacker-controlled text (branch names, titles, commit messages) into a shell script', () => {
    const scripts = runScripts(wf(f))
    expect(scripts).not.toMatch(/\$\{\{\s*github\.(head_ref|event\.|actor|ref_name)/)
    for (const m of scripts.matchAll(/\$\{\{\s*([^}]+?)\s*\}\}/g)) expect(m[1]).toMatch(/^(github\.sha|vars\.[A-Z_]+|steps\.\w+\.outputs\.\w+|secrets\.GITHUB_TOKEN)$/)
  })
  it('uses no long-lived AWS keys', () => {
    expect(text(f)).not.toMatch(/aws-access-key-id|aws-secret-access-key|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|secrets\.AWS/i)
  })
})

describe('ci.yml (pull requests, including from forks)', () => {
  const w = wf('ci.yml')
  it('runs on pull_request and on pushes to other branches only', () => {
    expect(Object.keys(w.on).sort()).toEqual(['pull_request', 'push'])
    expect(w.on.push['branches-ignore']).toEqual(['main'])
  })
  it('has no secrets, no environment, no AWS role and cannot request an identity token', () => {
    const t = text('ci.yml')
    expect(t).not.toMatch(/secrets\.|id-token|environment:|role-to-assume|configure-aws-credentials/)
  })
  it('runs the type check, the full suite with Redis required, an audit gate and a history secret scan', () => {
    const scripts = runScripts(w)
    expect(scripts).toContain('npm run type-check')
    expect(scripts).toContain('REQUIRE_REDIS=1 npm test')
    expect(scripts).toMatch(/npm audit --omit=dev --audit-level=critical/)
    expect(scripts).toMatch(/gitleaks[^\n]*detect|detect[^\n]*--baseline-path/)
    expect(scripts).toContain('--redact')
  })
  it('the scanner image is pinned by digest', () => {
    expect(text('ci.yml')).toMatch(/gitleaks@sha256:[0-9a-f]{64}/)
  })
})

describe('deploy.yml (main only)', () => {
  const w = wf('deploy.yml')
  it('runs only on pushes to main and by hand', () => {
    expect(Object.keys(w.on).sort()).toEqual(['push', 'workflow_dispatch'])
    expect(w.on.push.branches).toEqual(['main'])
  })
  it('without the AWS role configured it runs the tests only: build is skipped, and with it deploy, verify and rollback', () => {
    expect(String(w.jobs.build.if)).toContain("vars.AWS_BUILD_ROLE_ARN != ''")
    expect(w.jobs.test.if).toBeUndefined()
    // deploy and verify have no condition of their own, so GitHub skips them when the job they need was skipped
    expect(w.jobs.deploy.if).toBeUndefined()
    expect(w.jobs.verify.if).toBeUndefined()
  })
  it('can ask for an identity token only in the jobs that talk to AWS', () => {
    const withToken = Object.entries(w.jobs).filter(([, j]: any) => j.permissions?.['id-token'] === 'write').map(([n]) => n).sort()
    expect(withToken).toEqual(['build', 'deploy', 'rollback'])
    for (const [n, j] of Object.entries(w.jobs) as [string, any][]) if (!withToken.includes(n)) expect(j.permissions?.['id-token'], n).toBeUndefined()
  })
  it('the jobs that deploy run in the "production" environment (where the main-only rule and optional approval live)', () => {
    expect(w.jobs.deploy.environment).toBe('production')
    expect(w.jobs.rollback.environment).toBe('production')
  })
  it('the pipeline order is: test, build and push, deploy, verify, and roll back only if verification failed', () => {
    expect(w.jobs.build.needs).toBe('test')
    expect(w.jobs.deploy.needs).toBe('build')
    expect(w.jobs.verify.needs).toBe('deploy')
    expect(w.jobs.rollback.needs).toEqual(['deploy', 'verify'])
    expect(String(w.jobs.rollback.if)).toMatch(/needs\.deploy\.result == 'success'.*needs\.verify\.result == 'failure'/)
  })
  it('the build runs the full test suite first and scans the built browser files for secrets before pushing', () => {
    expect(runScripts(w)).toContain('REQUIRE_REDIS=1 npm test')
    const names = w.jobs.build.steps.map((s: any) => String(s.name ?? s.run ?? s.uses))
    expect(names.findIndex((n: string) => /browser files/i.test(n))).toBeGreaterThan(names.findIndex((n: string) => /^Build$/.test(n)))
    expect(names.findIndex((n: string) => /^Push$/.test(n))).toBeGreaterThan(names.findIndex((n: string) => /browser files/i.test(n)))
  })
  it('the image is tagged with the commit hash, never "latest"', () => {
    expect(text('deploy.yml')).toMatch(/lumen:\$\{\{ github\.sha \}\}/)
    expect(text('deploy.yml')).not.toMatch(/:latest/)
  })
  it('only one deploy runs at a time, and a running deploy is never cancelled half-way', () => {
    expect(w.concurrency).toEqual({ group: 'deploy-production', 'cancel-in-progress': false })
  })
  it('the settings come from repository variables, which hold nothing secret', () => {
    expect(text('deploy.yml')).toMatch(/vars\.AWS_BUILD_ROLE_ARN/)
    expect(text('deploy.yml')).toMatch(/vars\.AWS_DEPLOY_ROLE_ARN/)
    expect(text('deploy.yml')).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/)
  })
})

describe('dependabot', () => {
  const d = parse(readFileSync(join(__dirname, '..', '..', '.github', 'dependabot.yml'), 'utf8')) as any
  it('watches npm packages, the GitHub Actions pins and the Docker base image', () => {
    expect(d.updates.map((u: any) => u['package-ecosystem']).sort()).toEqual(['docker', 'github-actions', 'npm'])
  })
})
