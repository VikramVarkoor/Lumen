# ✦ Lumen

**Multi-model LLM gateway & streaming aggregator** — GPT-OSS 120B, Qwen 3.8 27B, and Gemini 3.5 Flash Lite answer your question in parallel over SSE, a Gemini judge synthesizes the best response, and a hardened Redis/nginx backend handles caching, coalescing, and rate limiting.

**[→ Live Demo](https://lumen-ten-psi.vercel.app/dashboard)** · **[Security & Threat Model](./SECURITY.md)**

---

## What it does

You type one question. Lumen streams responses token by token from three models simultaneously, computes a pairwise word-overlap agreement score (0–100%) in code, highlights where the models diverged side by side, and runs a Gemini judge to synthesize one reconciled answer and rank each model with scores and critiques.

Under the hood, the self-hosted stack pairs Next.js with Redis, nginx, and 30 ms SSE write batching to coalesce duplicate bursts, enforce shared multi-replica rate limits, and survive flood traffic or Redis outages.

## Features

- **Parallel streaming** — All selected models stream token by token simultaneously via SSE with 30 ms server-side write batching
- **Judge synthesis** — Gemini judge synthesizes one reconciled answer combining insights from all responses
- **Judge's verdict** — Ranks each model 1–10 with per-model critiques and a winner (UI feature, not a formal benchmark)
- **Agreement score** — Computes pairwise Jaccard word-overlap similarity between model responses in code (0–100%)
- **Divergence card** — Shows where models disagreed most, side by side
- **Collapsible model cards** — Preview mode by default, expand to read full response
- **Prompt templates & model selector** — Quick-start buttons and per-query model toggles
- **Auth & RLS query history** — Supabase email/password auth with signed-in query history enforced by Row-Level Security (no server-side service-role key)
- **Quota isolation** — Separate Groq and Gemini quotas so judge calls do not consume answer-model tokens
- **Share & export** — Copy a shareable link or download the synthesis as Markdown
- **Hardened gateway (Docker / Redis / nginx)** — Redis request coalescing, shared multi-replica rate limiting with in-memory fallback, CSP nonces, log secret redaction, and request-size/flood caps

## Stack

| Layer | Technology |
|-------|------------|
| Framework | Next.js 15 (App Router) |
| Language | TypeScript (strict) |
| Styling | Custom CSS |
| AI Providers | Groq API & Gemini API |
| Database & Auth | Supabase (PostgreSQL + Auth + RLS) |
| Caching & Limits | Redis (with in-memory fallback), nginx |
| Streaming | `ReadableStream` + SSE (30 ms batching) |
| Testing & CI | Vitest, Grafana k6, GitHub Actions, gitleaks |

## Models

| Role | Model |
|------|-------|
| Respondent 1 | GPT-OSS 120B |
| Respondent 2 | Qwen 3.8 27B |
| Respondent 3 | Gemini 3.5 Flash Lite |
| Judge & Verdict | Gemini |

---

## Benchmarks & Hardening

All load and abuse tests ran locally on a single laptop VM against the Docker + nginx + Redis stack with **mocked model providers** to isolate gateway overhead (not real upstream LLM latency). Full methodology, threat model, and open risks are in [`SECURITY.md`](./SECURITY.md) and [`docs/abuse-test.md`](./docs/abuse-test.md).

| Test | Setup | Result |
|------|-------|--------|
| **SSE write batching** | Fixed 300 req/s (30 ms batching vs. unbatched) | **23% lower median app CPU/req** (3.89 ms → 3.00 ms; 13% across full-rate-only runs) |
| **Redis coalescing** | 300 requests as 15 bursts of 20 identical prompts | **15 upstream runs served 300 requests**, 717 ms p95, 0 failures |
| **Shared rate limit** | 1,000 requests across 2 replicas (30 req/min cap) | **30 / 1,000 allowed** (vs. 62 allowed under per-process memory limits) |
| **Redis outage** | Redis stopped for 30 s under 60 req/s | **6,001 / 6,001 completed** via automatic in-memory fallback |
| **Single-IP flood** | 369,461 requests across 150 concurrent connections | **2 answered**, 10 calls reached mocked providers; `/api/health` stayed 200 |
| **Input & auth abuse** | 401 oversized bodies, 1,801 bad JSON, 4,001 bad-token `/api/history` hits | Oversized blocked at nginx (413), bad JSON rejected (400), 72/4,001 reached fake auth |

---

## Quick Start

### 1. Clone & install
```bash
git clone [https://github.com/VikramVarkoor/Lumen](https://github.com/VikramVarkoor/Lumen)
cd Lumen
npm install
```

### 2. Configure environment
```bash
cp .env.example .env.local
```

Fill in the keys from `.env.example`:
- `GROQ_API_KEY` — [console.groq.com](https://console.groq.com)
- Gemini API key (see `.env.example` for exact variable name)
- `NEXT_PUBLIC_SUPABASE_URL` — Supabase project URL
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — Supabase publishable/anon key
- `REDIS_URL` *(optional)* — enables shared caching, coalescing, and distributed rate limiting (falls back to in-memory without it)

> `SUPABASE_SERVICE_ROLE_KEY` is intentionally **not** used anywhere in the app; all DB reads and writes run with the caller's token under RLS.

### 3. Set up Supabase

1. Create a new project at [supabase.com](https://supabase.com)
2. Run the SQL schema and RLS migrations in `supabase/`
3. Enable **Email Auth** under Authentication → Providers

### 4. Run
```bash
# Local dev server
npm run dev

# Full containerized stack (Next.js + nginx + Redis)
docker compose up --build

# Unit, route, and security tests
npm test
```

Open [http://localhost:3000](http://localhost:3000)

---

## Architecture
```
app/
├── api/
│   ├── query/route.ts      ← SSE stream: parallel models, 30 ms batching, coalescing & caps
│   ├── history/route.ts    ← Query history (auth-gated, RLS + ownership filter)
│   ├── health/             ← Liveness + optional synthetic stream check
│   ├── capacity/           ← Public rate-limit / daily cap status
│   └── metrics/            ← Operator metrics (token-gated)
├── dashboard/page.tsx      ← Main UI
├── history/page.tsx        ← History browser
└── layout.tsx

lib/
├── ai/                     ← Provider streaming clients + Gemini judge & verdict
├── db/supabase.ts          ← Caller-scoped Supabase helpers (no service-role key)
├── hooks/
│   ├── useQuery.ts         ← Streaming state hook
│   └── useAuth.ts          ← Auth hook
└── utils/agreement.ts      ← Pairwise Jaccard word-overlap score

components/
├── query/                  ← QueryInput, ModelSelector
├── results/                ← ModelCard, SynthesisPanel, AgreementBadge, DivergenceCard, VerdictPanel
├── layout/Navbar.tsx
└── ui/AuthModal.tsx

infra/ & deploy/            ← nginx reverse proxy, AWS/CloudFront IaC, deploy scripts
loadtest/ & abuse/          ← Grafana k6 load scripts + local flood/slowloris/payload abuse suite
tests/                      ← Vitest unit, route, security, and CI policy tests (with mutation checks)
supabase/                   ← Schema & RLS migrations
SECURITY.md                 ← Full threat model, header summary, and open risks
```

## Streaming Protocol

The `/api/query` route streams all selected models concurrently via `Promise.all`, buffering outgoing SSE frames in 30 ms batches:
```
data: {"type":"response_chunk","modelId":"gpt-oss-120b","content":"..."}
data: {"type":"response_chunk","modelId":"qwen-3.8-27b","content":"..."}
data: {"type":"response_chunk","modelId":"gemini-3.5-flash-lite","content":"..."}
... (interleaved in 30 ms batches as models stream in parallel)
data: {"type":"agreement","agreement":{"score":22,"label":"low","breakdown":[...]}}
data: {"type":"synthesis_chunk","content":"..."}
... (Gemini judge synthesis streams token by token)
data: {"type":"verdict","verdict":{"best":"...","scores":[...],"reasoning":"..."}}
data: {"type":"done","queryId":"uuid-..."}
```

The `useQuery` hook updates each model's state independently as chunks arrive.

## Agreement Score

Computed in code using pairwise word-overlap (Jaccard similarity) across all model response pairs:

- **High** (60–100%): Models substantially agree
- **Medium** (35–59%): Partial agreement, mixed perspectives
- **Low** (0–34%): Models diverged significantly

## Deployment

- **Live demo (Vercel):** Serves the hosted app and signed-in Supabase history. Runs without Redis (uses in-memory rate-limit fallback). Set your provider keys and public Supabase vars in Vercel project settings:
```env
GROQ_API_KEY=gsk_...
NEXT_PUBLIC_SUPABASE_URL=[https://your-project.supabase.co](https://your-project.supabase.co)
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...
```
*(Plus your Gemini API key from `.env.example`.)*

- **Self-hosted / AWS stack:** Multi-replica Docker, nginx, Redis, and CloudFront configs live in `deploy/`, `infra/`, and `docker-compose.yml`. AWS deploy jobs in `.github/workflows/` are skipped until OIDC roles are provisioned.
