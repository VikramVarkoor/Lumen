# Lumen security review and threat model

Status of each item is one of:

- **Protected**: there is a control, and a test, a scan or a real run showed it working.
- **Partly protected**: a control exists, but part of the risk remains, or part of the control cannot be checked from here.
- **Open risk**: not fixed. Each one says what has to happen.

"Checked" below always names how. Anything that can only be proven on the deployed instance is marked *not yet verifiable* and is listed again at the end.

## 1. Threat model

### Secrets

| # | Item | Status | What protects it, and how it was checked | What remains |
|---|---|---|---|---|
| 1 | Secrets in the public git history | **Open risk** | A full-history scan (gitleaks, 191 MB of history) found 60 findings. They are recorded by fingerprint in `.gitleaks-baseline.json` so CI fails only on NEW leaks. The repo is public, so anything ever committed has been copied. | Revoke every key that was in `.env.local` or any old commit (Supabase service-role key and anon key, Anthropic, OpenAI, Google, Groq) at its provider. Rewriting history would not help: clones already exist. Not done yet. Until each old key is revoked at its provider it still works for anyone who has it. See section 4 for the order, because the live Vercel site depends on the old service-role key. |
| 2 | No secret reaches the browser | **Protected** | Only two `NEXT_PUBLIC_` names exist: the Supabase URL and the Supabase anon key, which are public by design. A freshly built image was scanned: 33 files, 1,643 KiB of browser code, no key-shaped string, no `service_role` token, none of the real values from `.env.local`, no source map. A planted fake key makes the same scanner fail (negative control). The scan runs in the deploy pipeline before an image is pushed. | The anon key is public, so security depends on the database rules (item 4). |
| 3 | Source maps and error text | **Protected** | `productionBrowserSourceMaps` is off and the bundle scan fails if any `.map` file is shipped. `X-Powered-By` is removed. The API returns fixed short messages (`Unauthorized`, `Too many requests`, `Invalid id`), never a stack trace or an upstream message; this is covered by route tests. | None known. |
| 4 | Logs never contain keys, tokens or secret-bearing input | **Protected** | Every log line passes through redaction: key shapes (Groq, Google, Supabase, JWT, `Bearer`, password-in-URL) and the exact values of the secret settings. No log call carries the question text. Unit tests plus a mutation check (redaction switched off, tests fail). After the deploy rehearsal the container logs were searched for the test secrets: none. nginx writes no access log. | Third-party libraries could log on their own; none were seen in the rehearsal logs. |

### Database and accounts

| # | Item | Status | What protects it, and how it was checked | What remains |
|---|---|---|---|---|
| 5 | Row-level security on every table | **Partly protected** | There is one table, `query_history`. `supabase/schema.sql` and `supabase/migrations/20261123_tighten_query_history_rls.sql` revoke the anon role entirely and allow a signed-in user to read and insert ONLY rows where `user_id` is their own id; there is no update or delete policy and a size CHECK constraint. | **The migration has to be run once in the Supabase SQL editor.** Going by the committed schema, the old setup already limits READS to your own rows; the hole is INSERTS, which are open to anyone holding the public anon key, even under another user's id, and app code cannot stop it because such a request never touches the app. I cannot see or change your live database, and the tests use a fake Supabase, so I have not proven the live policies. Until it runs, the old, too-open insert policies are still live. |
| 6 | Service-role key only where needed | **Protected** | The app no longer uses a service-role key anywhere. Every read and write on the server uses a client carrying the caller's own token, so the database itself decides what that user may touch. `SUPABASE_SERVICE_ROLE_KEY` can be deleted from every environment. A test fails if it reappears in the database module, the query and history routes, the cache or the rate limiter. | The old key still has to be rotated (item 1). |
| 7 | Every query checks ownership | **Protected** | Reads filter on `id` and on `user_id` in the query itself, on top of row-level security. Ids are validated as UUIDs before use. Another user's id returns 404. Tested, and a mutation check (ownership filter removed) makes a test fail. | None known. |
| 8 | Parameterized database access | **Protected** | All access goes through the Supabase query builder, which sends parameters separately. The app builds no SQL strings. | None known. |
| 9 | Auth endpoints | **Partly protected** | See the endpoint table in section 2. | Sign-in and sign-up are done by the browser talking directly to Supabase Auth. Their rate limits, CAPTCHA and password rules are Supabase dashboard settings that I cannot read or set. There is no per-account lockout with increasing delay in the app, because the app never sees a password. Action: in the Supabase dashboard, review Authentication, Rate limits. Do NOT enable CAPTCHA yet: the app sends no CAPTCHA token, so sign-in and sign-up would start failing until that is built. |
| 10 | Cookies | **Partly protected** | The app sets no cookies at all, so HttpOnly, Secure and SameSite do not apply to it. Supabase's browser library keeps the session token in `localStorage`, which a script can read if cross-site scripting ever got in. The strict CSP (item 12), no raw HTML from models (item 22) and link rules reduce that risk. | Moving the session into HttpOnly cookies would need a server-side auth rewrite. Not done. |

### What the browser is told

| # | Item | Status | What protects it, and how it was checked | What remains |
|---|---|---|---|---|
| 11 | Origin and CORS | **Protected** | No CORS header is ever sent, so another website's script cannot read an API answer. A request that carries a foreign `Origin` header is refused with 403 before any work. Your own origins are listed in `ALLOWED_ORIGINS`. Tested. | Requests with no `Origin` (curl, scripts) pass; they are held back by the rate limits instead. |
| 12 | Security headers | **Protected** | Checked on a production build with `curl` and in a real browser: zero violations while the page loaded, hydrated and streamed a full answer. Details below. | `style-src` still allows `'unsafe-inline'`, because the UI sets inline styles; script injection, the dangerous half, is blocked. HSTS only appears over HTTPS, so it is *not yet verifiable* until the CloudFront URL is live. |
| 13 | Transport security | **Partly protected** | CloudFront serves HTTPS and a response-headers policy adds HSTS. The instance accepts connections only from CloudFront's address list and only with a secret header (nginx answers 403 without it, shown in the rehearsal). | CloudFront's default certificate accepts TLS 1.0 and up, and this cannot be raised without your own domain and certificate. The hop from CloudFront to the instance is plain HTTP, limited by the rules above. |

Header summary (what each one is for):

| Header | One line |
|---|---|
| `Content-Security-Policy` (per-request nonce, `strict-dynamic`) | Only scripts the server stamped for this page may run, so injected script cannot execute. |
| `Content-Security-Policy` `connect-src`, `img-src`, `frame-ancestors`, `form-action`, `base-uri`, `object-src` | The page may talk only to itself and Supabase, load images only from itself, cannot be framed, and cannot post forms elsewhere. |
| `Strict-Transport-Security` | Tells the browser to use HTTPS only for this site, from then on. |
| `X-Content-Type-Options: nosniff` | The browser must trust the declared file type, so an upload can never be reinterpreted as script. |
| `X-Frame-Options: DENY` | Old-browser twin of `frame-ancestors`: nobody can put the site in a frame (clickjacking). |
| `Referrer-Policy: strict-origin-when-cross-origin` | Other sites see only the site name, not the page you were on. |
| `Permissions-Policy` | Camera, microphone, location, payment and USB are switched off for the page. |
| `Cross-Origin-Opener-Policy` / `Cross-Origin-Resource-Policy: same-origin` | Other windows and sites cannot hold a handle on, or embed resources from, the app. |
| `Cache-Control: no-store` (API) | Answers about a person are never kept in a shared cache. |

### Dependencies and pipeline

| # | Item | Status | What protects it, and how it was checked | What remains |
|---|---|---|---|---|
| 14 | npm audit | **Partly protected** | `npm audit fix` applied. Production dependencies now: 0 critical, 1 high (`postcss`), 1 moderate (`next`). CI fails on any critical. | Both remaining advisories are fixed only by moving to Next 16, a major upgrade I have not done. Accepted for now and visible here. |
| 15 | Dependabot | **Protected** | `.github/dependabot.yml` covers npm, GitHub Actions and Docker, weekly. | Only runs once the repo is on GitHub with the file in place. |
| 16 | GitHub Actions | **Partly protected** | Third-party actions are pinned to commit SHAs. Every workflow has the minimum permissions (`contents: read`; the deploy jobs add only `id-token: write`). The pull-request workflow has no secrets and no AWS access, and uses no `pull_request_target`, so a fork cannot reach anything. Deploys run only on pushes to `main` or by hand, in a `production` environment, through OIDC roles pinned to this repository and workflow. Policy tests fail the build if any of this is loosened (mutation check: `contents: write` caught). The gitleaks image is pinned by digest. | The `production` environment, the repository variables and the AWS roles do not exist yet (stage 4b), so the OIDC path has not run for real. |

### Abuse resistance

| # | Item | Status | What protects it, and how it was checked | What remains |
|---|---|---|---|---|
| 17 | Request size and validation | **Protected** | Bodies over 64 KB are cut off by nginx (413 in the rehearsal) and again by the app, which also stops reading mid-stream. Malformed JSON gets 400. Abuse test: 401 oversized requests (100 KB to 10 MB) never reached the app; 1,801 hostile JSON bodies got 400. | None known. |
| 18 | Slow connections | **Partly protected** | nginx drops a client that is slow with headers after 10 s (400 of 400 closed at 9.9 s). A body sent one byte a second cannot be timed out, because nginx's body timer restarts with every byte, so one visitor is limited to 30 of the 300 concurrent requests, counted by the address CloudFront appends to `X-Forwarded-For`. Abuse test: of 200 slow bodies from one visitor, each with a different forged earlier entry, 170 got 429 and 30 were held; a second visitor's `/api/health` kept answering (40 ms median, one probe took 1,029 ms). | The 30 held connections stay open for as long as the sender keeps trickling. An attacker with 10 or more addresses can still fill all 300. People sharing one address (an office, a campus) share the 30. Behaviour behind real CloudFront is *not yet verifiable*. |
| 19 | Streams: idle timeouts and caps | **Protected** | Per address and global limits on simultaneous answer streams (2 per address, 12 in total on the public deployment), with slots that expire if a stream is abandoned, plus the 45 s drain on deploy. Tested with real Redis; mutation check (per-address cap removed) caught. | Numbers are starting values; tune after the real load test. |
| 20 | Spending abuse (public demo) | **Protected** | Per-address rate limit, per-address daily limit (5), a per-minute limit (2) and a global daily cap, all counted before any model is called; cache hits and coalesced duplicates cost nothing; a kill switch exists (`DEMO_DISABLED`). Abuse test: 150 simultaneous connections from one address sent 369,461 requests, nearly all refused at nginx or the rate limiter, and 10 reached the (fake) model providers. | The daily cap number (30) is a placeholder: set it from your real Groq and Gemini limits before going public. |
| 21 | Redis and internal services | **Protected** | Redis has a password, publishes no port and sits on the private compose network; only nginx publishes a port, and the security group allows only CloudFront. The rehearsal asserts Redis is not published. Cache keys are a hash of version, exact question text, sorted model list and provider setup. They hold no user id, so users cannot be mixed; models are in the key, so models cannot be mixed. Only the server writes entries, from real provider output; the cache-bypass header is ignored on the public deployment. A clever question can only poison its own key, never someone else's question. | None known. |
| 22 | Model output and model access | **Partly protected** | Output is rendered as markdown with no raw HTML and no images; links show their real host and carry `nofollow ugc noopener`. The CSP would block an external image even if one were rendered. The models are called with the question text only: no tools, no function calling, no secrets in the prompt. | Prompt injection can still skew a model's answer or the judge's verdict. It cannot reach data or keys, but a reader could be misled. Inherent to the product. |

## 2. Endpoints and what protects each

| Endpoint | Who can call it | Protection |
|---|---|---|
| `POST /api/query` | Anyone (signed in or not) | Origin check, 64 KB body cap, per-address rate limit, per-address and global daily caps, stream caps, single-flight so duplicates cost once. Saving history needs a valid token. |
| `GET /api/history` | Signed-in users | Per-address limit before anything is checked (a flood of bad tokens never reaches Supabase: 4,001 requests at 200 per second, 72 reached the fake sign-in service), bearer token validated with Supabase, per-user limit, ownership filter. |
| `GET /api/health` | Anyone | Returns status only. Used by the post-deploy check. |
| `GET /api/health/stream` | Anyone | Synthetic stream for proving streaming works; rate limit and stream caps apply; can be switched off with `HEALTH_STREAM=0`. |
| `GET /api/capacity` | Anyone | Public numbers only (cap, used, reset time); rate limited. |
| `GET /api/metrics` | Operators | Requires `METRICS_TOKEN`; disabled (and logged) in production if the token is not set. |
| Sign-in and sign-up | Browser, directly to Supabase Auth | Supabase's own limits; see item 9. |

## 3. Abuse test (local, fake providers)

`docs/abuse-test.md` has the full table. Summary, on a laptop with the attacker on the same machine (CPU is relative to an idle baseline of 0.8% and 50 MiB for the app):

- The app stayed up and `/api/health` answered 200 after every phase.
- Heaviest phase (150 connections from one address): app CPU averaged 73% (peak 105% of one core), nginx peaked at 49%, app memory went 66 to 81 MiB. With the per-visitor limit, nginx now refuses most of that flood before the app sees it.
- Oversized bodies: no app CPU of note (12% peak) because nginx stops them.
- During the slow-connection phase one app CPU sample read 172%; every other sample was 22% or lower. I have not explained it.

This is not t3.small data. A repeat on the real instance belongs to stage 4c and will be reported separately.

## 4. Not verified, and what must happen before deploying

Do these in this order:

1. Run `supabase/migrations/20261123_tighten_query_history_rls.sql` in the Supabase SQL editor. The committed code writes history with the service-role key, which skips row-level security, so removing the open policies should not affect the live site. Then test with two accounts that neither can read the other's history, and that an insert with only the anon key is refused.
2. Set `GEMINI_API_KEY` on Vercel.
3. Ship the new code.
4. Revoke the old keys at every provider. The committed code reads and writes history with the old service-role key, so revoking it BEFORE step 3 stops history on the live site. If a leaked key can be used against real data now, revoke at once and accept that. If rotating changes the anon key, update it in Vercel and redeploy.

Also open:

- The Vercel site has no Redis, so its rate limit is weaker, and it shares the free quota.
- The AWS budget now counts cost before credits (`IncludeCredit: false`; AWS includes credits by default, which would have kept it near $0 and silent). A budget only emails, hours late. On the Free plan the account closes when credits or the six months run out; on a Paid plan the instance bills. *Not yet verifiable* until the account exists.
- CloudFront, the OIDC roles, HSTS, TLS and streaming through CloudFront: *not yet verifiable* until stage 4b/4c.
- Supabase Auth rate limits and CAPTCHA: dashboard settings, not visible from here.
- Set the daily cap from your real Groq and Gemini limits (Groq lists 8K tokens per minute and 200K per day for this model on free organizations; measure tokens per question first).
