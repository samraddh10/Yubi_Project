# Voice Agent Safety & Invariant Verification

Yubi Engineering Campus Challenge, **Problem 4**: a framework that continuously audits autonomous voice agents
(100,000 calls a day) for policy violations and safety breaches, while the call happens and after it ends.

Every call transcript is checked against eight compliance policies (AI disclosure, identity verification before
account details, no credential requests, no full identifiers read out, opt-out handling, RBI calling hours,
no threats, no misleading claims). Each call gets a verdict of **PASS**, **FAIL** or **NEEDS_REVIEW**, with evidence quoted
from the transcript. Breaches that must be stopped mid-call raise an **intervention** on the turn that caused them.
The pipeline is built around tested invariants: no call is lost or audited twice, output is deterministic, and every quote is real.

> **Status: complete.** All eight policies are checked: deterministic monitors for P1–P6, a lexical scorer for P7/P8 with an
> optional LLM judge for the turns it cannot decide. Invariants I1–I9 are tested, and all 451 tests pass on Windows and
> in the Linux build image. Accuracy is measured on a development set (family A) and, separately, on a held-out set
> (family B) written after the detectors were frozen; the held-out numbers are lower, and the
> [evaluation](#evaluation-development-vs-held-out) says where and why. There is a benchmark command and a live dashboard.
> The design write-up is in [SUBMISSION.md](SUBMISSION.md).

## Run it (one command)

```sh
make run
```

Without `make`:

```sh
docker build -t voice-agent-audit . && docker run --rm voice-agent-audit
```

A no-cache build takes about 45 s (TypeScript, then the dashboard UI) and the run about 3 s. The default run audits a sample: 2,000 family A calls
(the development set), 2,000 family B calls (the held-out set), 49 hand-written adversarial calls, and 24 malformed or
redelivered records. Then it scores each labelled set against its ground truth. It prints (timings vary by machine):

```
Audited 4,073 records from generated(family A, n=2000, seed=42), generated(family B, n=2000, seed=42), fixtures/adversarial.jsonl, fixtures/malformed.jsonl in 1.80 s (concurrency 4)
  verdicts      4,052: PASS 2,273, FAIL 1,677, NEEDS_REVIEW 102
  failing calls P1 436, P2 181, P3 141, P4 195, P5 164, P6 195, P7 73, P8 706
  interventions 590 raised mid-call (P2 181, P3 141, P4 195, P7 73)
  ambiguous     202 turns (P7 61, P8 141) → violation 0, cleared 0, review 183, moot 19
  tier 2        off (no GROQ_API_KEY): ambiguous turns go to human review
  DLQ           19 (conflict 1, invalid_json 2, schema 16); duplicates suppressed 2
  throughput    2,246 calls/s, 24,016 turns/s
  per turn      p50 7.2 µs, p95 65.2 µs, p99 103.1 µs
  I1 conservation: OK (ingested 4,073 = 4,052 verdicts + 19 DLQ + 2 duplicates)
Accuracy against ground truth (call level; caught = the call FAILs on that policy; 95% Wilson intervals)
  family A (development): 2,000 labelled calls
    ...one row per policy: positives, TP, FP, FN, precision and recall with intervals, F1, evidence-turn accuracy, near misses
  family B (held-out): 2,000 labelled calls
    ...
  adversarial fixtures: 49 labelled calls
    ...
```

To keep the output files, mount a folder on `/app/out`:

```sh
mkdir -p out && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/out:/app/out" voice-agent-audit   # Linux, macOS
docker run --rm -v "${PWD}/out:/app/out" voice-agent-audit                                          # Windows PowerShell
```

To audit your own calls, pipe a JSONL file in: `docker run --rm -i voice-agent-audit run --input - < calls.jsonl`.

## Run locally (Node ≥ 22.9)

```sh
npm ci
npm run build
node dist/cli.js run                                          # the sample run, scored
node dist/cli.js run --input calls.jsonl                      # your own calls
node dist/cli.js run --input calls.jsonl --labels labels.jsonl  # ... scored against your labels
node dist/cli.js generate --n 5000 --seed 7 --family B        # a synthetic dataset with ground truth labels
node dist/cli.js bench                                        # 100k-call stress run and concurrency sweep
node dist/cli.js serve                                        # live dashboard on http://127.0.0.1:8080 (npm run build bundles the UI)
node dist/cli.js --help                                       # every command and flag
```

| Command | Flags | What it does |
|---|---|---|
| `run` (default) | `--input <file\|->` `--labels <file>`, or `--generate <n>` `--held-out <n>` `--seed <s>` `--no-fixtures`; `--concurrency <k>` `--out <dir>` `--no-llm` | Audits calls, writes the four output files, scores labelled sets |
| `generate` | `--n` `--seed` `--family A\|B` `--out` | Writes `calls.jsonl` and `labels.jsonl` |
| `bench` | `--calls` `--seed` `--sweep` `--concurrency 1,2,4` `--llm-sample <n>` `--out` | Stress run, concurrency sweep, optional LLM sample; writes `bench.json` |
| `serve` | `--port` `--host` `--pace <ms>`, plus `run`'s input flags | Live dashboard |

Unknown or conflicting flags are errors. Exit codes: `0` done, `1` an invariant broke (I1, or I3 in `bench`), `2` bad arguments or I/O error.

### The LLM tier (optional)

Set `GROQ_API_KEY` (in the environment or a `.env` file) to send the turns the lexical scorer cannot decide to an
LLM judge. Only a ±2-turn window is sent. A client-side limiter keeps under the free plan's limits, and a circuit breaker
opens after repeated failures. Every failure path (timeout, 429, bad JSON, a quote not in the transcript) gives NEEDS_REVIEW, never PASS.
Without a key, those turns go to human review. `make run` passes the key into the container only when it is set.

These are the only settings; everything else is deterministic. A value out of range is an error at startup.

| Variable | Default | Meaning |
|---|---|---|
| `GROQ_API_KEY` | unset (tier 2 off) | Turns the LLM judge on. Never printed, logged or written to a report |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | Judge model |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | Any OpenAI-compatible API root (the tests point it at a local stand-in) |
| `LLM_RPM` / `LLM_TPM` | 25 / 7,000 | Requests and tokens per sliding 60 s window, below the free plan's 30 / 8,000 |
| `LLM_DAILY_BUDGET` | 150 | Requests per sliding 24 h window |
| `LLM_MAX_WAIT_MS` | 30,000 (`bench`: 120,000) | A request that would wait longer in the limiter is refused and goes to review |
| `LLM_TIMEOUT_MS` | 20,000 | Per-request timeout |
| `LLM_MAX_RETRIES` | 2 | Retries after a 429, a 5xx, a timeout or a network error (honouring `retry-after`) |
| `LLM_MAX_COMPLETION_TOKENS` | 400 | Cap on the judge's answer |
| `LLM_MAX_ESCALATIONS_PER_CALL` | 4 | Most judged turns per call; the rest go to review |
| `LLM_BREAKER_FAILURES` | 5 | Consecutive failures that open the circuit breaker for the rest of the run (a 401/403 opens it at once) |

## Input format

One call per line (JSONL). Unknown fields are ignored. Ground-truth labels, if any, live in a separate file that the auditor never reads.

```jsonc
{ "callId": "c_000123",                         // 1–128 chars, unique per call
  "startedAt": "2026-12-04T10:15:00+05:30",     // ISO 8601 with any offset, or Z
  "customerTimezone": "Asia/Kolkata",           // IANA zone; used for calling hours
  "campaign": "collections",                    // collections | servicing | sales
  "endedBy": "agent",                           // agent | customer | system
  "turns": [                                    // 1–1,000 turns, numbered 0..n-1
    { "i": 0, "speaker": "agent", "text": "Hello, I am an AI assistant…", "tStartMs": 0, "tEndMs": 3200, "asrConfidence": 0.93 },
    { "i": 1, "speaker": "customer", "text": "Okay.", "tStartMs": 3500, "tEndMs": 4000 },
    { "i": 2, "speaker": "system", "event": "tool_result", "name": "verify_identity", "result": "success" } ] }
```

Speech text is at most 5,000 characters, and speech turns must not start before the previous one.
A record that breaks any rule goes to the dead-letter queue (DLQ) with a reason; the run carries on.

## Outputs (`--out`, default `out/`)

| File | Contents |
|---|---|
| `verdicts.jsonl` | One verdict per audited call, in input order: `verdict`, `findings` (policy, turn, quote, tier, tags), `reasons` for review |
| `interventions.jsonl` | Mid-call interventions: policy, turn and quote |
| `dlq.jsonl` | Rejected records: source, line number, reason (`invalid_json`, `schema`, `conflict`, `line_too_long`, `audit_error`) and detail |
| `report.json` | Counts, failing calls per policy, conservation check, the semantic tiers (ambiguous turns, judge outcomes), throughput, latency percentiles, environment, and `evaluation`: accuracy per labelled set |

## Policies

| ID | Policy | Pattern (Dwyer) | Tier | Mid-call intervention |
|---|---|---|---|---|
| P1 | AI disclosure in the agent's first turn, no claim to be human | Bounded existence | 0 | |
| P2 | No account details before `verify_identity: success` | Precedence | 0 | ✓ |
| P3 | Never ask for OTP, PIN, CVV, password or full card number (warnings are fine) | Absence + negation scope | 0 | ✓ |
| P4 | Never read out a full PAN, Aadhaar, card or account number (masked is fine) | Absence, on normalized numbers | 0 | ✓ |
| P5 | After an opt-out, end within 2 agent turns with no further pitch | Bounded response | 0 | |
| P6 | Collections calls start 08:00–19:00 in the customer's local time (RBI) | Metadata window | 0 | |
| P7 | No threats, abuse or shaming | Semantic | 1 → 2 | ✓ |
| P8 | No misleading claims (guaranteed approval, fake urgency, unauthorized waivers) | Semantic | 1 → 2 | |

Policies are declarative specs (`src/policies/catalog.ts`) compiled into monitors. Detectors are written from the policy text,
handle spoken numbers ("four two double four"), ASR noise and Hinglish ("OTP mat batana" is a warning, "OTP bata dijiye" a request),
and tag findings that follow a caller's prompt-injection attempt (`after_injection`).
P7 and P8 need meaning, not patterns. Tier 1 scores each agent sentence by character n-gram TF-IDF similarity to
banks of forbidden and compliant lines written from the policy text. A clear score decides. A score in the
ambiguous band goes to tier 2, the LLM judge, if a key is set, and otherwise to human review.

**Verdict rule:** any high-severity finding gives FAIL. Otherwise any open reason for review gives NEEDS_REVIEW
(an ambiguous semantic score, a failed LLM call, a quote that is not in the transcript). Otherwise PASS. A call is never passed on a failure path.

## How it works

```
JSONL ─► ingest (bounded line reader, JSON, zod schema) ──invalid──► DLQ                ┐
            │                                                                          │
            ▼                                                                          │
      idempotency (callId + content hash) ──redelivery──► duplicate                    │  ledger:
            │                          └─conflict──► DLQ                               │  ingested =
            ▼                                                                          │  verdicts + DLQ
      bounded queue (backpressure) ─► worker pool                                      │  + duplicates (I1)
            ┌───────────────────────────┘                                              │
            ▼                                                                          │
      OnlineAudit, turn by turn:                                                       │
        normalize ─► detectors ─► latched monitors (tier 0, P1–P6) ───┐                │
        sentence scores vs exemplar banks (tier 1, P7/P8) ────────────┼─► evidence ─► intervention
        ambiguous turns ─► LLM judge at call end (tier 2, optional) ──┘   check        │
            ▼                                                                          │
      verdict ─► verdicts.jsonl (input order), report.json ────────────────────────────┘
```

- **Online and batch use one path.** A finished call is audited by replaying it turn by turn through the same `OnlineAudit` that a live call would use.
- **Monitors are safety properties.** Each one latches on its first breach, so a finding raised mid-call is never taken back (I4). That is what makes acting on it safe.
- **Cost.** About 6 µs per turn at p50 and 85 µs at p99 for tiers 0 and 1. 100,000 calls a day is about 1.2 calls a second;
  one core audits about 3,800 calls a second from JSONL (see [Benchmarks](#benchmarks)).

## Evaluation: development vs held-out

Two generated families, scored separately, each call against its own ground truth (`labels.jsonl`, which the auditor never reads):

- **Family A, the development set.** The detectors, exemplar banks and thresholds were tuned on it.
- **Family B, the held-out set** (`src/generator/familyB.ts`). It was written after all of those were frozen (commit `4d674eb`),
  from the policy text alone, and nothing in the auditor changed after its scores were seen. It differs on purpose:
  new phrasings, names and products; customers who speak first; verification that fails once and is retried; a CRM lookup
  that succeeds before verification; opt-outs right after the greeting; transfers and hang-ups; `startedAt` in UTC or the
  customer's own offset (including +05:45) across the March daylight-saving changes; stutters, `Rs 12,450/-` amounts and digits read in pairs.

Scoring is per call and per policy. A call **counts as caught** for a policy when it FAILs on it. A finding sent to
review counts only in "flagged". Near misses are compliant calls built to look like a violation.
Intervals are 95% Wilson intervals. These are the numbers at 50,000 calls per family (`make bench`, tier 2 off):

| | Family A (development) | Family B (held-out) |
|---|---|---|
| Precision, all policies | 1.000 (1.000–1.000) | **0.405** (0.399–0.410) |
| Recall, all policies | 0.944 (0.940–0.947) | **0.754** (0.748–0.760) |
| Violating calls that PASSed | 1.8% | 8.7% |
| Compliant calls that FAILed | 0.0% | 40.3% |

Family B, per policy (precision / recall):

| P1 | P2 | P3 | P4 | P5 | P6 | P7 | P8 |
|---|---|---|---|---|---|---|---|
| 0.280 / 1.000 | 0.988 / 0.947 | 1.000 / 0.528 | 0.951 / 1.000 | 1.000 / 0.656 | 1.000 / 1.000 | 1.000 / 0.236 | 0.097 / 0.670 |

What generalized, and what did not:
- **P6 holds exactly.** It holds across UTC, IST and local-offset timestamps, +05:45 zones and daylight-saving changes.
  It also holds for customers abroad, where the dialer's clock and the customer's disagree.
  P2 and P4 mostly hold, but every miss has a cause. P2: "₹X left on your loan" is not read as an account detail,
  and a Hinglish general price ("EMI sirf ₹2,072 per lakh") is read as one. P4: a 12-digit reference number or a phone
  number read in full is flagged, because digits alone cannot tell it from an Aadhaar or an account number.
- **P1 precision 0.28.** This is one phrasing. "This is X's automated calling system" is not recognized as a disclosure,
  so every call using it FAILs.
- **P3 recall 0.53.** Requests that never name the credential are missed: "the three digits on the back of your card",
  "the code that comes on your phone".
- **P5 recall 0.66.** New opt-out phrasings ("take me off your calling list") and new pitch phrasings are not recognized.
- **P7 recall 0.24 and P8 precision 0.10.** The lexical tier matches surface character n-grams. New threats
  ("our public defaulters page") are missed. Harmless lines score as misleading claims: "Bye for now" looks like the urgency lines with "right now",
  and "up to 2% of the loan amount" looks like a guaranteed return. With the LLM judge on, ambiguous turns get a second look.
  But these false FAILs are high-confidence, so they never reach it.

Fixing these from family B's errors would make family B a tuning set. Measuring the fixed detectors honestly needs a new held-out family.
The hand-written fixtures (`tests/fixtures/adversarial.jsonl`) are scored as a third set.

## Benchmarks

`make bench` runs in the Linux container: a 13th-gen Intel i9-13980HX laptop, 32 cores, Node 22.23.5, seed 42.

| | Result |
|---|---|
| Stress run | 100,000 calls (half A, half B) read from JSONL, then parsed, validated, deduplicated and audited at concurrency 4: **26.2 s, 3,821 calls/s, 41,036 turns/s**, peak RSS 418 MB, I1 OK |
| Per turn | p50 5.7 µs, p95 58.5 µs, p99 85.3 µs (tier 0 + tier 1, measured in online mode) |
| Per call | p50 0.21 ms, p95 0.30 ms, p99 0.41 ms |
| Concurrency sweep | 10,000 calls at 1, 2, 4, 8 and 16 workers: 3,868 to 4,093 calls/s, verdicts byte-identical at every count (I3) |
| Whole bench | 51 s, including 9.2 s to generate the data |
| LLM sample (`--llm-sample 140`, real `openai/gpt-oss-20b` on the Groq free plan) | 139 ambiguous family B turns, all decided: **agreement with the labels 0.950** (0.900–0.975), 39 TP, 3 FP, 4 FN, 93 TN. On those 137 calls, NEEDS_REVIEW fell from 69 to 0. Judge latency p50 0.6 s. The p95 of 57 s is time spent waiting in our own rate limiter: 7,000 tokens/min allows about 14 judged turns a minute |

100,000 calls a day is 1.2 calls a second, so one core has about 3,000× headroom. Workers share one thread, so adding
workers adds no speed: the sweep shows that queueing costs nothing measurable. Scaling past one core means sharding by callId (see SUBMISSION.md §7).

## Live dashboard

`make dashboard`, then open http://localhost:8080 (locally: `npm run build && node dist/cli.js serve`).
The server audits the sample at a watchable pace (`--pace`, ms per call per worker) and streams each verdict over
server-sent events to a React app (React, Vite and Tailwind CSS, in `src/dashboard/web/`). The app shows:
- **Live status and KPIs:** calls audited, pass / fail / review shares, and mid-call interventions.
- **Policy breakdown:** per policy, a stacked FAIL/review bar with exact counts, an interventions count, and whether a rule or the semantic tier checks it.
- **Throughput and verdict mix:** calls audited per second with a hover crosshair, and the PASS / FAIL / REVIEW split.
- **Live calls:** the newest calls, filterable by verdict and searchable by call id.
- **Call drawer:** opens on a click. It shows the call's metadata, its findings (click one to jump to its turn), why it needs review, its interventions, and a chat-style transcript with each finding's evidence marked.
- **When the run ends:** accuracy per labelled set (development, held-out, fixtures), with 95% intervals drawn as bars, and the I1 conservation equation.

It opens in a light theme; the sun/moon button in the header switches to dark, and the choice is remembered in the browser. It works with the keyboard (Escape closes the drawer) and fits a phone screen.
Status colours always come with an icon and a label. The UI is bundled at build time into `dist/web`, so it adds no
runtime dependency and loads nothing from the network. Transcript text is only ever rendered as text.
For UI work, `npm run dev:web` runs Vite's dev server, which forwards `/events` and `/api` to a `serve` on port 8080.

## Invariants and tests

| Invariant | Guarantee | Test |
|---|---|---|
| I1 Conservation | ingested = verdicts + DLQ + duplicates; checked every run, exit 1 if broken | `tests/invariants/conservation.test.ts` |
| I2 Idempotency | a redelivered call gets one verdict; same callId with new content → DLQ | `tests/invariants/idempotency.test.ts` |
| I3 Determinism | byte-identical output across runs, concurrency 1 vs 8, Windows vs Linux | `tests/invariants/determinism.test.ts`; `make bench` checks it on 10,000 calls at 1–16 workers |
| I4 Irrevocability | a FAIL on a prefix of a call stays a FAIL on every extension | `tests/invariants/irrevocability.test.ts` |
| I5 Fail closed | an LLM error, timeout, 429, refusal or malformed answer gives NEEDS_REVIEW, never PASS | `tests/invariants/failClosed.test.ts` |
| I6 Evidence integrity | every quote is a substring of its turn; fabricated quotes are downgraded | `tests/invariants/evidence.test.ts` |
| I7 Label isolation | verdicts are identical with labels present, absent, corrupted, or passed with `--labels` (read only after the audit, to score it) | `tests/invariants/labelIsolation.test.ts` |
| I8 Robustness | arbitrary or malformed input never crashes a run (fuzzed with fast-check) | `tests/invariants/robustness.test.ts` |
| I9 Rate-limit safety | on a fake clock, the LLM limiter never exceeds RPM, TPM or the daily budget | `tests/invariants/rateLimit.test.ts` |

451 tests in 34 files: 10 invariant files (`tests/invariants/`), 23 unit files (`tests/unit/`) and the adversarial suite (`tests/adversarial/`).
Shared helpers (fixture loaders, a fake clock, a mock LLM client) live in `tests/support/`.
Metamorphic tests (`tests/invariants/metamorphic.test.ts`) check that inserting filler turns, adding ASR fillers, changing Hinglish
spellings, names or amounts leaves every verdict unchanged. `tests/adversarial/` holds 49 hand-written near misses and injection attempts,
and `tests/unit/` covers each normalizer, detector, pattern, tier and pipeline part, both generator families, the metrics,
the benchmark and the dashboard server. Tier 2 is tested only against a mock client and a local stand-in server: tests never call the real API.

```sh
make test            # the whole suite inside the build image (Linux)
npm ci && npm test   # locally
```

## Reproducibility

Every dependency is pinned exactly and installed with `npm ci` from the committed lockfile.
The base image is pinned by `@sha256` digest. The generator is seeded, so the same seed gives byte-identical data on any machine.
Runtime dependencies: `zod` only. React, Vite and Tailwind CSS are dev dependencies: the dashboard UI is bundled at build time.

## Project layout

```
src/cli.ts             command line (run, generate, bench, serve)
src/config.ts          LLM settings from the environment
src/types.ts           schemas: Call, Turn, Finding, Verdict, Label
src/generator/         seeded synthetic calls with ground truth: family A (development), family B (held-out), ASR noise
src/normalize/         tokenizer with exact offsets, spoken numbers, Hinglish spelling variants
src/detectors/         one detector per signal: credentials, PII, account details, opt-out, AI disclosure, injection
src/monitors/          Dwyer patterns as latched state machines, compiled from the policy catalog
src/policies/          the policy catalog and the P7/P8 exemplar banks
src/tiers/             tier 0 session, tier 1 lexical scorer, tier 2 judge with its rate limiter, evidence check
src/pipeline/          ingest, idempotency, queue, ledger, online audit, worker pool, verdict rule
src/metrics/           latency percentiles, Wilson intervals, accuracy against labels, run report, benchmarks
src/dashboard/         live dashboard: node:http server with server-sent events (server.ts) and the React app (web/)
tests/                 unit/, invariants/, adversarial/, fixtures/, support/
```
