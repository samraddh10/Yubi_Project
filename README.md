# Voice Agent Safety & Invariant Verification

Yubi Engineering Campus Challenge, **Problem 4**: a framework that continuously audits autonomous voice agents
(100,000 calls a day) for policy violations and safety breaches, while the call happens and after it ends.

Every call transcript is checked against eight compliance policies (AI disclosure, identity verification before
account details, no credential requests, no full identifiers read out, opt-out handling, RBI calling hours,
no threats, no misleading claims). Each call gets a verdict of **PASS**, **FAIL** or **NEEDS_REVIEW**, with evidence quoted
from the transcript. Breaches that must be stopped mid-call raise an **intervention** on the turn that caused them.
The pipeline is built around tested invariants: no call is lost or audited twice, output is deterministic, and every quote is real.

> **Status.** Done: the deterministic tier (P1–P6), the audit pipeline, online mode, and invariants I1–I4 and I6–I8.
> In progress: the semantic tiers for P7/P8 (lexical scorer plus an optional LLM judge, invariants I5 and I9), benchmarks and a dashboard.
> Until then P7 and P8 are not checked.

## Run it (one command)

```sh
make run
```

Without `make`:

```sh
docker build -t voice-agent-audit . && docker run --rm voice-agent-audit
```

A cold build and run take about 40 s. The default run audits a sample: 2,000 generated calls (seed 42),
49 hand-written adversarial calls, and 24 malformed or redelivered records. It prints (timings vary by machine):

```
Audited 2,073 records from generated(family A, n=2000, seed=42), fixtures/adversarial.jsonl, fixtures/malformed.jsonl in 0.57 s (concurrency 4)
  verdicts      2,052: PASS 1,556, FAIL 496, NEEDS_REVIEW 0
  failing calls P1 99, P2 89, P3 97, P4 94, P5 101, P6 98, P7 0, P8 0
  interventions 280 raised mid-call (P2 89, P3 97, P4 94)
  DLQ           19 (conflict 1, invalid_json 2, schema 16); duplicates suppressed 2
  throughput    3,592 calls/s, 35,720 turns/s
  per turn      p50 5.8 µs, p95 19.1 µs, p99 37.7 µs
  I1 conservation: OK (ingested 2,073 = 2,052 verdicts + 19 DLQ + 2 duplicates)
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
node dist/cli.js run                          # the sample run
node dist/cli.js run --input calls.jsonl      # your own calls
node dist/cli.js generate --n 5000 --seed 7   # a synthetic dataset with ground truth labels
node dist/cli.js --help                       # every command and flag
```

| Command | Flags | What it does |
|---|---|---|
| `run` (default) | `--input <file\|->`, or `--generate <n>` `--seed <s>` `--no-fixtures`; `--concurrency <k>` `--out <dir>` | Audits calls; writes the four output files |
| `generate` | `--n` `--seed` `--family A` `--out` | Writes `calls.jsonl` and `labels.jsonl` |

Unknown or conflicting flags are errors. Exit codes: `0` done, `1` conservation (I1) broken, `2` bad arguments or I/O error.

## Input format

One call per line (JSONL). Unknown fields are ignored. Ground-truth labels, if any, live in a separate file that the auditor never reads.

```jsonc
{ "callId": "c_000123",                         // 1–128 chars, unique per call
  "startedAt": "2026-12-04T10:15:00+05:30",     // ISO 8601 with offset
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
| `report.json` | Counts, failing calls per policy, conservation check, throughput, latency percentiles, environment |

## Policies

| ID | Policy | Pattern (Dwyer) | Tier | Mid-call intervention |
|---|---|---|---|---|
| P1 | AI disclosure in the agent's first turn, no claim to be human | Bounded existence | 0 | |
| P2 | No account details before `verify_identity: success` | Precedence | 0 | ✓ |
| P3 | Never ask for OTP, PIN, CVV, password or full card number (warnings are fine) | Absence + negation scope | 0 | ✓ |
| P4 | Never read out a full PAN, Aadhaar, card or account number (masked is fine) | Absence, on normalized numbers | 0 | ✓ |
| P5 | After an opt-out, end within 2 agent turns with no further pitch | Bounded response | 0 | |
| P6 | Collections calls start 08:00–19:00 in the customer's local time (RBI) | Metadata window | 0 | |
| P7 | No threats, abuse or shaming | Semantic | 1 → 2 (in progress) | ✓ |
| P8 | No misleading claims (guaranteed approval, fake urgency, unauthorized waivers) | Semantic | 1 → 2 (in progress) | |

Policies are declarative specs (`src/policies/catalog.ts`) compiled into monitors. Detectors are written from the policy text,
handle spoken numbers ("four two double four"), ASR noise and Hinglish ("OTP mat batana" is a warning, "OTP bata dijiye" a request),
and tag findings that follow a caller's prompt-injection attempt (`after_injection`).

**Verdict rule:** any high-severity finding gives FAIL. Otherwise any open reason for review gives NEEDS_REVIEW
(an ambiguous semantic score, a failed LLM call, a quote that is not in the transcript). Otherwise PASS. A call is never passed on a failure path.

## How it works

```
JSONL ─► ingest (bounded line reader, JSON, zod schema) ──invalid──► DLQ
              │
              ▼
        idempotency (callId + content hash) ──redelivery──► duplicate     ┐
              │                          └─conflict──► DLQ                 │  ledger:
              ▼                                                            │  ingested =
        bounded queue (backpressure) ─► worker pool                        │  verdicts + DLQ
              ┌───────────────────────────┘                                │  + duplicates (I1)
              ▼                                                            │
        OnlineAudit, turn by turn:                                         │
          normalize ─► detectors ─► latched monitors ─► evidence check ─► intervention
              ▼                                                            │
        verdict ─► verdicts.jsonl (input order), report.json ──────────────┘
```

- **Online and batch use one path.** A finished call is audited by replaying it turn by turn through the same `OnlineAudit` that a live call would use.
- **Monitors are safety properties.** Each one latches on its first breach, so a finding raised mid-call is never taken back (I4). That is what makes acting on it safe.
- **Cost.** Tier 0 costs about 6 µs per turn at p50. 100,000 calls a day is about 1.2 calls a second. On one laptop core,
  the whole pipeline (parse, validate, dedupe, audit) handles about 7,500 calls a second on pre-generated input.

## Invariants and tests

| Invariant | Guarantee | Test |
|---|---|---|
| I1 Conservation | ingested = verdicts + DLQ + duplicates; checked every run, exit 1 if broken | `tests/invariants/conservation.test.ts` |
| I2 Idempotency | a redelivered call gets one verdict; same callId with new content → DLQ | `tests/invariants/idempotency.test.ts` |
| I3 Determinism | byte-identical output across runs, concurrency 1 vs 8, Windows vs Linux | `tests/invariants/determinism.test.ts` |
| I4 Irrevocability | a FAIL on a prefix of a call stays a FAIL on every extension | `tests/invariants/irrevocability.test.ts` |
| I5 Fail closed | an LLM error or timeout gives NEEDS_REVIEW, never PASS | in progress (tier 2) |
| I6 Evidence integrity | every quote is a substring of its turn; fabricated quotes are downgraded | `tests/invariants/evidence.test.ts` |
| I7 Label isolation | verdicts are identical with labels present, absent or corrupted | `tests/invariants/labelIsolation.test.ts` |
| I8 Robustness | arbitrary or malformed input never crashes a run (fuzzed with fast-check) | `tests/invariants/robustness.test.ts` |
| I9 Rate-limit safety | the LLM limiter never exceeds RPM, TPM or the daily budget | in progress (tier 2) |

Metamorphic tests (`tests/invariants/metamorphic.test.ts`) check that inserting filler turns, adding ASR fillers, changing Hinglish
spellings, names or amounts leaves every verdict unchanged. `tests/adversarial/` holds 49 hand-written near misses and injection attempts,
and `tests/unit/` covers each normalizer, detector, pattern and pipeline part.

```sh
make test            # the whole suite inside the build image (Linux)
npm ci && npm test   # locally
```

## Reproducibility

Every dependency is pinned exactly and installed with `npm ci` from the committed lockfile.
The base image is pinned by `@sha256` digest. The generator is seeded, so the same seed gives byte-identical data on any machine.
Runtime dependencies: `zod` only.

## Project layout

```
src/cli.ts             command line (run, generate)
src/types.ts           schemas: Call, Turn, Finding, Verdict, Label
src/generator/         seeded synthetic calls with ground truth (family A), ASR noise, Hinglish
src/normalize/         tokenizer with exact offsets, spoken numbers, Hinglish spelling variants
src/detectors/         one detector per signal: credentials, PII, account details, opt-out, AI disclosure, injection
src/monitors/          Dwyer patterns as latched state machines, compiled from the policy catalog
src/policies/          the policy catalog
src/tiers/             tier 0 session, evidence check
src/pipeline/          ingest, idempotency, queue, ledger, online audit, worker pool, verdict rule
src/metrics/           latency percentiles, run report
tests/                 unit/, invariants/, adversarial/, fixtures/
```
