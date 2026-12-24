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
