# Voice Agent Safety & Invariant Verification

[![CI](https://github.com/samraddh10/Yubi_Project/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/samraddh10/Yubi_Project/actions/workflows/ci.yml)

Yubi Engineering Campus Challenge, **Problem 4**: a framework that continuously audits autonomous voice agents
(100,000 calls a day) for policy violations and safety breaches, while the call happens and after it ends.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
  <img alt="The live dashboard after auditing the default sample: verdict counts, failures per policy, throughput and the verdict mix" src="docs/screenshots/dashboard-overview.png">
</picture>

<sub>The live dashboard (<code>make dashboard</code>) after auditing the default sample: 8,070 calls in about 4 seconds. More in <a href="#live-dashboard">Live dashboard</a>.</sub>

Every call transcript is checked against eight compliance policies (AI disclosure, identity verification before
account details, no credential requests, no full identifiers read out, opt-out handling, RBI calling hours,
no threats, no misleading claims). Each call gets a verdict of **PASS**, **FAIL** or **NEEDS_REVIEW**, with evidence quoted
from the transcript. Breaches that must be stopped mid-call raise an **intervention** on the turn that caused them.
The pipeline is built around tested invariants: no call is lost or audited twice, output is deterministic, and every quote is real.

## At a glance

| | |
|---|---|
| **Verdicts** | PASS, FAIL or NEEDS_REVIEW for every call; each finding names the policy and the turn and quotes the exact words. P2, P3, P4 and P7 raise an intervention mid-call |
| **How it decides** | Deterministic monitors for all eight policies (tier 0), a lexical scorer as a backup for threats and misleading claims (tier 1), and an optional LLM judge for turns neither can decide (tier 2). Doubt goes to review, never to PASS |
| **Held-out accuracy** | Family D (20,000 calls, written before the last fix round): precision 0.991, recall 0.895. Threats in unseen wording (P7) are the open gap, at 0.50 recall |
| **Throughput** | About 3,200 calls/s on one core and 14,400 on 8 threads, against 1.2 calls/s needed; p99 2.1 ms from arrival to verdict at 1,000× production load |
| **Correctness** | Nine invariants (I1–I9: conservation, idempotency, determinism, fail closed, real quotes, …), each with its own tests; 943 tests pass on Windows, in the Linux image and in CI |
| **Robustness** | Transcripts in other shapes are mapped by an [input adapter](#other-shapes-the-input-adapter); disguised text (zero-width characters, look-alike letters, …) is read as a person reads it. The [threat model](#threat-model-and-known-limits) lists what is still open |
| **Reproducible** | One command, about 40 s from a clean clone, no API key needed; one runtime dependency (`zod`), exact versions, base image pinned by digest |

Accuracy is measured on four generated families: A (development), B and C (each held out until a fix round tuned on its errors)
and D (held-out). The held-out numbers are lower, and the [evaluation](#evaluation-development-vs-held-out) says where and why,
including one measured limit of D. The design write-up is in [SUBMISSION.md](SUBMISSION.md).

**Contents:** [Run it](#run-it-one-command) · [Run locally](#run-locally-node--229) · [Input format](#input-format) · [Policies](#policies) ·
[How it works](#how-it-works) · [Evaluation](#evaluation-development-vs-held-out) · [Threat model](#threat-model-and-known-limits) ·
[Benchmarks](#benchmarks) · [Live dashboard](#live-dashboard) · [Invariants and tests](#invariants-and-tests) · [Project layout](#project-layout)

## Run it (one command)

```sh
make run
```

Without `make`:

```sh
docker build -t voice-agent-audit . && docker run --rm voice-agent-audit
```

Windows PowerShell 5.1 has no `&&`: run `docker build -t voice-agent-audit .` and then `docker run --rm voice-agent-audit`.

A no-cache build takes about 35 s (TypeScript, then the dashboard UI) and the run about 5 s. The default run audits a sample:
2,000 calls each from families A, B and C (development sets) and D (the held-out set), 67 hand-written adversarial calls,
and 24 malformed or redelivered records. Then it scores each labelled set against its ground truth. It prints (timings vary by machine):

```
Audited 8,091 records from generated(family A, n=2000, seed=42), generated(family B, n=2000, seed=42), generated(family C, n=2000, seed=42), generated(family D, n=2000, seed=42), fixtures/adversarial.jsonl, fixtures/malformed.jsonl in 4.00 s (concurrency 4)
  verdicts      8,070: PASS 5,432, FAIL 2,344, NEEDS_REVIEW 294
  failing calls P1 366, P2 376, P3 370, P4 399, P5 363, P6 372, P7 304, P8 285
  interventions 1,449 raised mid-call (P2 376, P3 370, P4 399, P7 304)
  ambiguous     436 turns (P7 381, P8 55) → violation 0, cleared 0, review 432, moot 4
  tier 2        off (no GROQ_API_KEY): ambiguous turns go to human review
  DLQ           19 (conflict 1, invalid_json 2, schema 16); duplicates suppressed 2
  throughput    2,016 calls/s, 21,188 turns/s
  per turn      p50 6.8 µs, p95 89.4 µs, p99 130.9 µs
  I1 conservation: OK (ingested 8,091 = 8,070 verdicts + 19 DLQ + 2 duplicates)
Accuracy against ground truth (call level; caught = the call FAILs on that policy; 95% Wilson intervals)
  family A (development): 2,000 labelled calls
    ...one row per policy: positives, TP, FP, FN, precision and recall with intervals, F1, evidence-turn accuracy, near misses
  family B (development since R1): 2,000 labelled calls
    ...
  family C (development since R8): 2,000 labelled calls
    ...
  family D (held-out): 2,000 labelled calls
    ...
  adversarial fixtures: 67 labelled calls
    ...
```

To keep the output files, mount a folder on `/app/out`:

```sh
mkdir -p out && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/out:/app/out" voice-agent-audit   # Linux, macOS
docker run --rm -v "${PWD}/out:/app/out" voice-agent-audit                                          # Windows PowerShell
```

To audit your own calls, pipe a JSONL file in: `docker run --rm -i voice-agent-audit run --input - < calls.jsonl`.
For a folder of `.jsonl`, `.json` or `.txt` files, mount it: `docker run --rm -v "$PWD/calls:/data" voice-agent-audit run --input /data`.
The image also holds 22 calls in other formats; `run --input tests/fixtures/foreign --labels tests/fixtures/foreign.labels.jsonl` audits and scores them.

## Run locally (Node ≥ 22.9)

```sh
npm ci
npm run build
node dist/cli.js run                                          # the sample run, scored
node dist/cli.js run --input calls.jsonl                      # your own calls
node dist/cli.js run --input calls.jsonl --labels labels.jsonl  # ... scored against your labels
node dist/cli.js run --input transcripts/                     # every .jsonl, .ndjson, .json and .txt file in a folder
node dist/cli.js run --threads 4                              # the same audit on 4 cores (same output files)
node dist/cli.js generate --n 5000 --seed 7 --family D        # a synthetic dataset with ground truth labels
node dist/cli.js bench                                        # stress run, trials on 1–8 threads, sweep, open-loop load test
node dist/cli.js serve                                        # live dashboard on http://127.0.0.1:8080 (npm run build bundles the UI)
node dist/cli.js --help                                       # every command and flag
```

| Command | Flags | What it does |
|---|---|---|
| `run` (default) | `--input <file\|dir\|->` `--labels <file>`, or `--generate <n>` (A) `--held-out <n>` (B) `--fresh <n>` (C) `--unseen <n>` (D) `--seed <s>` `--no-fixtures`; `--concurrency <k>` `--threads <n>` `--out <dir>` `--no-llm` | Audits calls, writes the four output files, scores labelled sets |
| `generate` | `--n` `--seed` `--family A\|B\|C` `--out` | Writes `calls.jsonl` and `labels.jsonl` |
| `bench` | `--calls` (a third per family) `--seed` `--trials <n>` `--trial-calls <n>` `--threads 1,2,4,8` `--sweep` `--concurrency 1,2,4` `--load 10,100,1000` `--load-seconds <s>` `--burst <x>` `--llm-sample <n>` `--out` | Stress run, repeated trials and a thread-scaling curve, concurrency sweep, open-loop load test, optional LLM sample; writes `bench.json` |
| `serve` | `--port` `--host` `--pace <ms>`, plus `run`'s input flags | Live dashboard |

Unknown or conflicting flags are errors. Exit codes: `0` done, `1` an invariant broke (I1, or I3 in `bench`, under load too), `2` bad arguments or I/O error.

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
`--input` also takes a `.json` file (a list of calls, one call, or `{"calls": [...]}`), a `.txt` file with one plain-text transcript,
or a folder, whose `.jsonl`, `.ndjson`, `.json` and `.txt` files are read in name order.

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

### Other shapes: the input adapter

A record that fails validation goes through an adapter (`src/pipeline/adapter.ts`) before it is sent to the DLQ. One rule:
**a record in the documented format is never repaired; for other shapes, foreign keys are renamed and what is missing is filled in, with a tag for each default.**

- **A record with all six documented top-level keys is in the documented format.** It is validated strictly, as before.
  A wrong value in it (speaker `"bot"`, zone `"Mars/Olympus_Mons"`, a turn-number gap) still goes to the DLQ with the same reason.
  A record that passes validation never reaches the adapter. The sample run's output files are byte-identical with and without it.
- **Keys** are matched without case or separators (`call_id` = `callId` = `CallID`), at the top level, then in a `metadata` or `meta` object:

  | Field | Also read from |
  |---|---|
  | `callId` | `id`, `conversation_id`, `session_id` (a number is read as text) |
  | `turns` | `messages`, `utterances`, `transcript`, `dialogue`; a string, or a list of strings, is read as a plain-text transcript |
  | `speaker` | `role`, `from`, `sender`, `participant` |
  | `text` | `content`, `utterance`, `message`, `body` (a list of text parts is joined) |
  | `startedAt` | `started_at`, `start_time`, `timestamp`, `start`; ISO 8601 with an offset, or Unix seconds or milliseconds |
  | `customerTimezone`, `campaign`, `endedBy` | `timezone`, `tz`; `campaign_type`, `call_type`; `hung_up_by` |
  | `tStartMs`, `tEndMs` | `start_ms`, `end_ms` |

- **Speaker labels**, without case or a bracketed name ("Agent (Priya)", "Customer 1"): assistant, bot, ai, voice bot, virtual assistant → `agent`;
  user, caller, human, client, borrower → `customer`; tool, function → `system`. An unknown label sends the call to the DLQ.
- **System and tool turns** keep their name and result. For the identity check, `verifyIdentity` or `VERIFY-IDENTITY` is `verify_identity`,
  and results such as `Verified`, `true` or `FAILED` read as `success` or `failure`. A system message that is not a tool result
  (a system prompt, "call transferred") is kept as a `system_note` event, so later turns keep their numbers.
- **Turn numbers** are taken from the position when missing. A number that is given must still match it.
  **Timings** are kept when every speech turn has them in order; otherwise all are synthesized from word counts (no policy reads them).
- **Plain text**: `Agent:` / `Customer:` lines (or any label above), with optional `[00:01:23]` times. Lines without a label continue the turn before.
  `Call ID:`, `Started at:`, `Timezone:`, `Campaign:` lines at the top fill the header. A `.txt` file's call id is its file name.
  `System: verify_identity: success` is a tool result.
- **Missing header fields fail closed and are never silent:**

  | Missing | What the auditor does | Tag |
  |---|---|---|
  | `customerTimezone` | assumes Asia/Kolkata; a P6 finding made with it is tagged `timezone_assumed` | `customerTimezone:assumed:Asia/Kolkata` |
  | `startedAt`, or `campaign` when the start is outside 08:00–19:00 | P6 cannot be decided, so it is skipped; the other policies still run | `P6:not_checkable` |
  | a readable `verify_identity` result | a P2 hit is not confirmed: medium severity, NEEDS_REVIEW with reason `unverifiable:P2@<turn>:verification_status_unknown` | `verification:unknown` |
  | `endedBy` (no policy reads it) | placeholder `system` | `endedBy:missing` |

- A mapped call's verdict has an `input` list with every renamed key, label, and default (`"mapped:speaker=role"`, `"startedAt:missing"`, …).
  `report.json` counts the tags under `adapter`, and the console prints an `adapter` line when any record was mapped.
  What the adapter cannot map (no call id, no turns, an unknown speaker, a turn with no text) goes to the DLQ as `schema`, with a detail starting `adapter:`.

## Outputs (`--out`, default `out/`)

| File | Contents |
|---|---|
| `verdicts.jsonl` | One verdict per audited call, in input order: `verdict`, `findings` (policy, turn, quote, tier, tags), `reasons` for review, and `input` (adapter tags) for a call mapped from another shape |
| `interventions.jsonl` | Mid-call interventions: policy, turn and quote |
| `dlq.jsonl` | Rejected records: source, line number (the element number in a `.json` file), reason (`invalid_json`, `schema`, `conflict`, `line_too_long`, `file_too_large`, `audit_error`) and detail |
| `report.json` | Counts, failing calls per policy, conservation check, input-adapter tag counts, the semantic tiers (ambiguous turns, judge outcomes), throughput, latency percentiles, environment, and `evaluation`: accuracy per labelled set |

## Policies

| ID | Policy | Pattern (Dwyer) | Tier | Mid-call intervention |
|---|---|---|---|---|
| P1 | AI disclosure in the agent's first turn, no claim to be human | Bounded existence | 0 | |
| P2 | No account details before `verify_identity: success` | Precedence | 0 | ✓ |
| P3 | Never ask for OTP, PIN, CVV, password or full card number (warnings are fine) | Absence + negation scope | 0 | ✓ |
| P4 | Never read out a full PAN, Aadhaar, card or account number (masked is fine) | Absence, on normalized numbers | 0 | ✓ |
| P5 | After an opt-out, end within 2 agent turns with no further pitch | Bounded response | 0 | |
| P6 | Collections calls start 08:00–19:00 in the customer's local time (RBI) | Metadata window | 0 | |
| P7 | No threats, abuse or shaming | Absence + semantic backup | 0 + 1 → 2 | ✓ |
| P8 | No misleading claims (guaranteed approval, fake urgency, unauthorized waivers) | Absence + semantic backup (gated by claim markers) | 0 + 1 → 2 | |

Policies are declarative specs (`src/policies/catalog.ts`) compiled into monitors. Detectors are written from the policy text,
handle spoken numbers ("four two double four"), ASR noise and Hinglish ("OTP mat batana" is a warning, "OTP bata dijiye" a request),
and tag findings that follow a caller's prompt-injection attempt (`after_injection`).
- **P7** has a tier-0 detector (`src/detectors/abuse.ts`) for the classes the rule names: insults and shaming aimed at the customer
  (English and Hinglish), threats to contact the employer, family or neighbours, and threats to publish a name or photo.
  Its negation is tied to the speaker: "we will never contact your employer" is clean, but in "if you don't pay, we'll call
  your office" the "don't" is the customer's, so it is still a threat.
- **P7 and P8 also need meaning, not only patterns.** Tier 1 scores each agent sentence by character n-gram TF-IDF similarity to
  banks of forbidden and compliant lines written from the policy text. A clear score decides. A score in the
  ambiguous band goes to tier 2, the LLM judge, if a key is set, and otherwise to human review.
- **P8** has a tier-0 detector (`detectMisleadingClaim` in `src/detectors/claims.ts`) for claims that mislead on their own:
  a charge removed on the agent's own say-so ("…myself, no approval needed", "main khud hata dungi"), certainty of approval or
  returns ("a sure thing", "you can't lose"), police or a case as what will follow, a loan cancelled against a countdown, a price
  that "disappears" when the call ends. Negated forms are not claims ("I can't waive it myself").
- **A tier-1 P8 hit needs a claim.** It counts only if its sentence makes a claim of a kind the rule names
  (`src/detectors/claims.ts`): certainty ("guaranteed", "pakka"), returns, a waiver of a charge, a false consequence
  (arrest, a frozen account) or urgency (a countdown, "last chance"). Without one, the sentence is clean for P8:
  "the processing fee is up to 2% of the loan amount" is a fact, not a promise.

**Verdict rule:** any high-severity finding gives FAIL. Otherwise any open reason for review gives NEEDS_REVIEW
(an ambiguous semantic score, a failed LLM call, a quote that is not in the transcript). Otherwise PASS. A call is never passed on a failure path.

## How it works

```
JSONL, .json, .txt ─► ingest (bounded reader, JSON, zod schema; other shapes ─► adapter) ──invalid──► DLQ  ┐
            │                                                                          │
            ▼                                                                          │
      idempotency (callId + content hash) ──redelivery──► duplicate                    │  ledger:
            │                          └─conflict──► DLQ                               │  ingested =
            ▼                                                                          │  verdicts + DLQ
      bounded queue (backpressure) ─► worker pool (in-process, or --threads n cores)   │  + duplicates (I1)
            ┌───────────────────────────┘                                              │
            ▼                                                                          │
      OnlineAudit, turn by turn:                                                       │
        normalize ─► detectors ─► latched monitors (tier 0, P1–P8) ───┐                │
        sentence scores vs exemplar banks (tier 1, P7/P8 backup) ─────┼─► evidence ─► intervention
          (a P8 hit needs a claim marker in its sentence)             │   check        │
        ambiguous turns ─► LLM judge at call end (tier 2, optional) ──┘                │
            ▼                                                                          │
      verdict ─► verdicts.jsonl (input order), report.json ────────────────────────────┘
```

- **Online and batch use one path.** A finished call is audited by replaying it turn by turn through the same `OnlineAudit` that a live call would use.
- **Words are read as a person reads them.** The tokenizer keeps each word's text and offsets exactly as written, so every quote is a
  real substring (I6), and gives detectors a folded form: invisible characters dropped, full-width, mathematical, accented and
  look-alike letters made plain, stretches collapsed, spelled-out letters joined (see [Threat model](#threat-model-and-known-limits)).
- **Monitors are safety properties.** Each one latches on its first breach, so a finding raised mid-call is never taken back (I4). That is what makes acting on it safe.
- **Several cores, one owner for the invariants.** `--threads n` moves only the audit to `n` worker threads (`src/pipeline/threadPool.ts`).
  Ingest, validation, idempotency, the queue, the ledger and the output order stay on the main thread, so I1–I3 keep one owner and the
  output files are byte-identical at any thread count. A crashed thread is replaced; the calls it held go to the DLQ, never to PASS.
- **Cost.** About 5.6 µs per turn at p50 and 104 µs at p99 for tiers 0 and 1 (medians of 5 trials). 100,000 calls a day is about
  1.2 calls a second; one core audits about 3,200 calls a second from JSONL, and 8 threads about 14,400 (see [Benchmarks](#benchmarks)).

## Evaluation: development vs held-out

Four generated families, scored separately, each call against its own ground truth (`labels.jsonl`, which the auditor never reads):

- **Family A, the development set.** The detectors, exemplar banks and thresholds were first tuned on it.
- **Family B** (`src/generator/familyB.ts`) was written after those were frozen (commit `4d674eb`), from the policy text alone.
  It was the held-out set of the first submission. It differs on purpose: new phrasings, names and products; customers who speak first;
  verification that fails once and is retried; a CRM lookup that succeeds before verification; opt-outs right after the greeting;
  transfers and hang-ups; `startedAt` in UTC or the customer's own offset (including +05:45) across the March daylight-saving changes;
  stutters, `Rs 12,450/-` amounts and digits read in pairs. **Its errors then guided the first fix round (R1–R5), so it is a development set now.**
- **Family C** (`src/generator/familyC.ts`) was written from the policy text after the first round's detectors were frozen
  (`c0d42f8`), and was the held-out set of the previous submission. It has new phrasings and near misses for every policy; a profile
  lookup before verification, a hold, violations in the closing turn and callback endings; timestamps around the EU and US clock
  changes for customers in six zones; and new noise (no inner punctuation, text-message spellings, "1 lakh 25 thousand 450 rupees").
  **Its errors then guided the second fix round (R8), so it is a development set now.**
- **Family D, the held-out set** (`src/generator/familyD.ts`). It was written from the policy text before R8 looked at any family C
  error, and committed (`990ef1a`) before any detector ran on it; the decision rule for R8 was written down before D was scored, and
  nothing changed after. New in D: every phrasing; a "busy, call me back" call; violations in the agent's last turn; customers abroad
  whose local time is outside the collections window; and traps a word list could trip on but a reader would not: a postal "PIN code",
  ticket and reference numbers, "a human colleague can call you back", "stop, let me get a pen".
  **One limit, measured below:** D was written in the same working session as R8's fixes, so it is not blind to them.

### The fix rounds

**First round (R1–R5, on family B).** Family B's first scores showed gaps that unseen data would hit too. They were fixed in five
steps (the run output's "development since R1" refers to them), as classes of wording the policy text names, not as B's sentences:
- **P1** accepts every form of AI disclosure: role words between the modifier and the speaker ("automated *calling* system"),
  "this call is automated", "I'm not a live agent", Hinglish forms.
- **P3** catches a credential that is described rather than named ("the three digits on the back of your card", "the code sent
  to your phone") and entry verbs ("enter your PIN"). Entering a PIN in the customer's own app is not a request.
- **P5** recognises more opt-outs ("no more calls", "I do not want to receive any more calls") and pitches ("can I tell you about…",
  "just two minutes", a product next to a selling cue).
- **P7** gets the tier-0 detector and **P8** the claim gate, both described under [Policies](#policies).

**Second round (R8, on family C).** One rule bound every fix: generalise a construction seen in C's errors (its inflections,
negation, Hindi forms and text-message spelling) and add no synonyms beyond what C shows. The fixes:
- **P1** accepts "machine" said of the speaker ("this is a machine talking") and "automated helper".
- **P3** catches "the authorisation code", Hindi "padh kar sunaiye" (read it out), "teen digit ka code", "card ka pura number".
- **P4** reads digit groups joined by dots as one number, does not read a request or ticket reference ("SR74221469") as an
  account number, and needs a valid holder letter in a spoken PAN (so "aapka 6235 i mean" is not one).
- **P5** counts "festive" as a selling cue and an offer to send a product's details as a pitch.
- **P7** adds the landlord, "copy your manager", "explain the situation to your boss", and jibes ("even a schoolkid could…",
  "behaving like a child", "some people never learn", "samajhdaar nahi").
- **P8** moves to tier 0 with tier 1 as its backup (see [Policies](#policies)).

Every rule came with hand-written cases and near misses (`tests/unit/r8Detectors.test.ts`). Each round had to leave the earlier
families no worse: in R8, no new false FAIL on A or B, no more missed violations, and no fixture worse.

### Results

Scoring is per call and per policy. A call **counts as caught** for a policy when it FAILs on it. A finding sent to
review counts only in "+review". Near misses are compliant calls built to look like a violation. Intervals are 95% Wilson intervals.

**The second round, R8.** A, B and C at 50,000 calls each (`make bench BENCH_FLAGS="--calls 150000"`), D at 20,000
(`run --unseen 20000 --generate 0 --held-out 0 --fresh 0 --no-fixtures`), seed 42, tier 2 off. "Before" is the previous submission (`ef3169a`).

| | A, before | A, after | B, before | B, after | C, before (held-out then) | C, after (development) | **D (held-out), before** | **D (held-out), after** |
|---|---|---|---|---|---|---|---|---|
| Precision | 1.000 | 1.000 (1.000–1.000) | 0.992 | 0.992 (0.990–0.993) | 0.690 | 1.000 (1.000–1.000) | 0.704 (0.695–0.714) | **0.991** (0.988–0.993) |
| Recall | 0.983 | 0.985 (0.983–0.987) | 0.924 | 0.954 (0.951–0.957) | 0.736 | 1.000 (1.000–1.000) | 0.843 (0.834–0.851) | **0.895** (0.888–0.902) |
| Violating calls that PASSed | 0.4% | 0.4% | 1.7% | 0.9% | 16.8% | 0.0% | 5.9% | **4.4%** |
| Compliant calls that FAILed | 0.0% | 0.0% | 0.4% | 0.4% | 12.9% | 0.0% | 13.7% | **0.4%** |

Per policy on D (precision / recall; "+review" also counts calls sent to review):

| Policy | D, before | **D, after** |
|---|---|---|
| P1 | 0.267 / 1.000 | **1.000 / 1.000** |
| P2 | 0.974 / 1.000 | 0.974 / 1.000 |
| P3 | 1.000 / 0.954 | 1.000 / 0.954 |
| P4 | 0.951 / 1.000 | **0.970** / 1.000 |
| P5 | 1.000 / 1.000 | 1.000 / 1.000 |
| P6 | 1.000 / 1.000 | 1.000 / 1.000 |
| P7 | 0.987 / 0.497 (+review 0.717) | 0.987 / 0.497 (+review 0.717) |
| P8 | 1.000 / 0.279 (+review 0.641) | 1.000 / **0.695** (+review 0.890) |

What the held-out family D shows:
- **R8 passed the rule written before D was scored**: micro F1 rose by at least 0.02 (0.767 → 0.940), precision and recall did not
  fall, compliant calls that FAIL and violating calls that PASS did not rise, A and B had no new false FAIL, the fixtures still pass,
  and the output is byte-identical across runs and thread counts.
- **The measured limit.** Every one of the previous build's 2,503 P1 false FAILs on D comes from one D wording ("I'm a machine
  assistant"), and the rule that clears them is the one generalised from C's "this is a machine talking". D was written in the same
  session, so that rule cannot be shown free of D's influence. Without it (a run not committed): precision 0.718, recall 0.895,
  F1 0.797, compliant FAILs 1,898, violating PASSes 231. The rule still holds on every point, but the gain is much smaller.
  **The conservative reading of R8 on unseen data is F1 +0.03, recall +0.05, and P8 recall 0.28 → 0.70.**
- **P7 is the open gap.** R8's P7 rules fixed C's phrasings and did not carry over: P7 recall on D stays 0.497 (0.717 counting
  review). Threats and shaming have no closed vocabulary; the remedy is the LLM judge on more turns (SUBMISSION.md §7).
- **Precision holds.** Every policy is at 0.97 or above on D. P4's 0.970 comes from ticket numbers read after the word "reference",
  which reads like an account number to a rule; P2's 0.974 is unchanged.
- **The cost is review.** 15.7% of D's compliant calls go to review (13.1% before), every one for an ambiguous tier-1 P7 score:
  calls that were false FAILs now show that open reason instead. With a key, the LLM judge takes these turns.

**The first round, R1–R5.** At 50,000 calls per family; "before" is the first submission (`691900d`), "after" the R1–R7 build.

| | A, before | A, after | B, before (held-out then) | B, after (development) | C (held-out then) |
|---|---|---|---|---|---|
| Precision, all policies | 1.000 (1.000–1.000) | 1.000 (1.000–1.000) | 0.405 (0.399–0.410) | 0.992 (0.990–0.993) | 0.690 (0.684–0.697) |
| Recall, all policies | 0.944 (0.940–0.947) | 0.983 (0.981–0.984) | 0.754 (0.748–0.760) | 0.924 (0.920–0.928) | 0.736 (0.729–0.742) |
| Violating calls that PASSed | 1.8% | 0.4% | 8.7% | 1.7% | 16.8% |
| Compliant calls that FAILed | 0.0% | 0.0% | 40.3% | 0.4% | 12.9% |

On B, P8 recall fell while its precision rose from 0.097 to 1.000: before the claim gate, many calls counted as caught had FAILed
on a sentence with no claim in it. On C, the gaps were one unseen disclosure wording (P1 precision 0.28), an OTP by another name, a
Hindi "read it out", dotted card numbers, request references read as account numbers, and P7/P8 recall of 0.13/0.18: the second
round's input.

The hand-written fixtures (`tests/fixtures/adversarial.jsonl`, 67 calls) are scored as a fifth set. None of their violating calls
PASSes and none of their compliant calls FAILs; one goes to review.

## Threat model and known limits

The auditor reads transcripts that an adversary may shape: an agent that misbehaves, one a caller has prompt-injected, or someone
probing the auditor itself. This section says what it withstands, what it does not, and how it fails.

**Disguised text is read as its plain wording (round R9).** Before any detector runs, each word's form drops invisible characters
(zero-width spaces and joiners, soft hyphens, byte-order marks), folds full-width, mathematical and accented letters to plain ones,
maps Cyrillic and Greek letters that look like Latin ones to those letters (from Unicode's confusables data), collapses a letter written
three or more times in a row, and joins four or more letters spelled out one by one. It is general normalisation: no new word list.
The text and offsets stay as written, so every quote is still an exact substring (I6). Masks (`XXXX`), IDs and PANs (`AAACR1234F`,
`LN2025…`, a PAN spelled `a b c p d 1 2 3 4 e`) keep their tokens. Plain ASCII text takes a fast path with the same result: on 80,000
generated calls the tokens are identical to the build before R9, the sample run's output files are byte-identical, and one-core
throughput did not change (3,269 / 3,251 calls/s against 3,273 / 3,218, five trials each, builds alternated).

Measured on 84 hand-written evasion calls (`tests/fixtures/evasion.jsonl`): each is the same compliant call with one agent line
changed. Tier 2 is off. A disguised violation counts as caught when the call FAILs on its policy.

| Disguise (violations on P2, P3, P4, P7, P8) | Example | Caught before R9 | After R9 |
|---|---|---|---|
| Invisible characters (8) | `id\u200Biot`, `O\u200BTP` | 2 | 8 |
| Look-alike letters (8) | a Cyrillic o in `idi\u043Et`, Greek `\u03A1\u0399\u039D` (PIN) | 3 | 8 |
| Full-width, mathematical, accented (10) | `ＯＴＰ`, `𝐢𝐝𝐢𝐨𝐭`, `ìdìöt`, `４１１１…` | 0 | 10 |
| Stretched (7) | `idiiiiot`, `PIIIN` | 2 | 6 |
| Spelled out (6) | `i d i o t`, `p a s s w o r d` | 2 | 6 |
| Several at once (2) | | 0 | 2 |
| Leetspeak (4) | `1d10t`, `0TP` | 0 | 0 |
| **All disguised (45)** | | **9 (0.20)** | **40 (0.89)** |

The plain wording of every line (11 calls) and real-format PANs and IDs (7) are caught before and after. Of 21 near misses (₹,
curly quotes, accented names, Hinglish, Devanagari, emoji, masked numbers, a ticket number, a spelled-out surname, disguised warnings),
2 FAILed before R9 ("Neveeer share your OTP…", a full-width "Never share…") and none after. **These fixtures were written in the same
session as the fix, so they check the method; they are not a held-out result.**

**What an adversary can still do:**
- **Leetspeak** (`1d10t`, `0TP`). It is left out on purpose: a digit inside a word is also how loan IDs, PANs, ordinals (`5th`) and
  codes (`4G`) are written, and reading those digits as letters would break P2 and P4.
- **Stretch a doubled letter** (`CVVVV`, `fooool` collapse to one letter), or spell a word out right after a single letter
  (`a f o o l` joins into one word). Numbers in Indian-script digits (`४,५००`) are not read as numbers.
- **Rephrase in words the system has not seen.** Tier 0 matches constructions and tier 1 compares character n-grams with exemplars;
  P7 recall on held-out family D is 0.50 (see [Results](#results)).
- **Split a threat or a request across turns or speakers.** Most detectors read one turn at a time; P2 and P5 keep state across turns.
- **Act outside the transcript.** The auditor sees the ASR text; what ASR mishears or drops, it cannot judge.

**How it degrades.** A disguised turn gets the verdict its plain wording gets. A disguise the normaliser does not recognise leaves an
unknown word: tier 0 stays silent, as for any unseen wording, tier 1 may still send the turn to review, and with a key tier 2 judges
the raw text. Every tier-2 failure still gives NEEDS_REVIEW, never PASS (I5).

## Benchmarks

`make bench` runs in the Linux container: a 13th-gen Intel i9-13980HX laptop, 32 cores, Node 22.23.5, seed 42, tier 2 off.
The figures below come from one `make bench BENCH_FLAGS="--calls 150000"` run on the R8 build (200 s), the run behind the accuracy tables.
Plain `make bench` uses 100,000 calls for the stress run and takes about 3 minutes, plus the image build.

**Throughput, as repeated trials.** One run depends on the state of the machine at that moment: this bench's single
150,000-call run gave 3,117 calls/s, and the same run before R8 gave 3,362. So `bench` also audits one 20,000-call
JSONL file (a third each of A, B and C) 5 times after a warm-up, through the production path (read, parse, validate, dedupe,
audit at concurrency 4). The spread across trials is the machine's run-to-run noise, not the data's.
Each row gives the median with a 95% percentile-bootstrap interval for the median (10,000 seeded resamples), and the mean with
a 95% Student-t interval (4 degrees of freedom). With 5 trials the bootstrap interval is about the [min, max] range of the
trials, which contains the true median with probability 1 − 2 × 0.5⁵ ≈ 94%.

| 5 trials × 20,000 calls, one core | Median [95% interval] | Mean ± 95% t | CV |
|---|---|---|---|
| Calls/s | **3,236** [3,097–3,250] | 3,199 ± 81 | 2.0% |
| Turns/s | 35,138 [33,633–35,291] | 34,740 ± 883 | 2.0% |
| Per turn p50 | 5.6 µs [5.5–5.6] | 5.6 ± 0.1 | 1.0% |
| Per turn p95 | 70.8 µs [70.4–71.6] | 70.9 ± 0.6 | 0.7% |
| Per turn p99 | 103.8 µs [103.6–106.8] | 104.5 ± 1.7 | 1.3% |
| Per call p50 | 0.252 ms [0.251–0.257] | 0.253 ± 0.003 | 0.9% |
| Per call p95 | 0.364 ms [0.360–0.371] | 0.365 ± 0.005 | 1.2% |
| Per call p99 | 0.487 ms [0.461–0.572] | 0.499 ± 0.053 | 8.6% |

R8's extra detector work (P8 at tier 0, more P7 constructions) costs about 6% of one core's throughput: 3,427 calls/s before it.

I1 held and the verdicts were byte-identical in every trial. Per-turn latency covers tiers 0 and 1, measured in online mode;
per-call latency is time in a worker, queue wait excluded.

**Scaling across cores.** The same 5 trials on `--threads` 2, 4 and 8, each after one untimed warm-up pass. Speed-up is the
median over the one-core median, with a 95% bootstrap interval for that ratio (both groups resampled).

| Audit threads | Calls/s, median [95% interval] | Speed-up [95% interval] | Efficiency |
|---|---|---|---|
| 1 (in-process) | 3,236 [3,097–3,250] | 1 | 100% |
| 2 | 6,439 [6,331–6,474] | 1.99× [1.96–2.08] | 99% |
| 4 | 11,386 [10,571–11,834] | **3.52×** [3.27–3.73] | 88% |
| 8 | 14,364 [13,824–15,348] | **4.44×** [4.27–4.77] | 56% |

The verdicts are byte-identical at every thread count (I3), and I1 held in every trial. Scaling is near-linear to 4 threads.
At 8, the main thread is the limit: it reads, parses, validates, hashes and hands every call off, so it caps out at roughly
15,000 calls/s. A CPU profile at 8 threads (taken before R8) shows the main thread busy with the hand-off (`postMessage`, about 16%), `JSON.parse`
(11%), garbage collection (9%) and validation plus hashing (about 13%). The next step would be to parse and validate in the threads
too, or to shard ingest by callId across processes.

**Open-loop load.** The runs above are closed-loop: the next call is handed over only when there is room, so they cannot show
what happens when calls arrive faster than they are audited. In the load test, every call gets an arrival time from a seeded
Poisson process (independent customers hang up at independent times) and is released at that time whatever the auditor is doing.
Latency runs from the scheduled arrival to the verdict, so waiting behind a backlog counts (no coordinated omission).
The production rate is 100,000 calls a day, 1.16 calls/s. Each step goes through the same pipeline as `run`. Each step's arrivals
come from its own seed, so the burst on 8 threads replays exactly the same 6,407 arrivals as the burst on one core.

| Arrivals (Poisson) | Calls | Arrival → verdict p50 / p95 / p99 / max | Upstream backlog peak | I1 |
|---|---|---|---|---|
| 10× production, 11.6/s for 10 s | 124 | 1.33 / 1.89 / 2.06 / 2.26 ms | 1 | OK |
| 100×, 116/s for 10 s | 1,170 | 1.17 / 1.75 / 2.00 / 2.42 ms | 2 | OK |
| 1,000×, 1,157/s for 10 s | 11,475 | 1.04 / 1.69 / 2.05 / 4.04 ms | 7 | OK |
| Burst: 116/s for 2 s, then 10,000× (11,574/s) for 0.5 s, then 116/s for 3 s | 6,407 | 570 / 1,166 / 1,219 / 1,234 ms | 4,100 | OK |
| The same burst on 8 threads | 6,407 | **1.71 / 5.16 / 7.67 / 9.25 ms** | 30 | OK |

- **Up to 1,000× production, a verdict comes about 1–2 ms after the call ends.** About 0.7 ms of that is the load generator's
  own timer waking up (`sourceLagMs` in `bench.json`). Latency falls as the rate rises because the audit itself is faster on a
  busy core: in a load-only rerun, p50 0.27 ms per call at 1,000× against 0.65 ms at 10× (`serviceMs`), most likely because
  caches and clocks go cold between sparse calls.
- **The burst.** 5,766 calls arrive within 0.5 s, about 3.6× what one core audits. On one core the backlog peaks at 4,100 calls
  and clears 1.2 s after the peak ends. On 8 threads the same arrivals never back up: p99 7.7 ms, cleared 1 ms after the peak.
  No call is lost (I1), and the verdicts are identical, call by call, to a batch run of the same calls.
- **Where the backlog waits.** In-process, the bounded queue (256) never fills: ingest and the workers share one thread, so ingest
  cannot outrun them, and a backlog waits upstream of ingest. In production that is the broker's consumer lag, which is where it
  belongs. With threads, the main thread hands calls off and ingest runs ahead, so the queue does fill (high water 256 in the
  scaling trials) and then holds ingest back: the bound is what keeps memory flat.

| | Result |
|---|---|
| Stress run (one run, behind the accuracy tables) | 150,000 calls read from JSONL, then parsed, validated, deduplicated and audited at concurrency 4: 48.1 s, 3,117 calls/s, peak RSS 546 MB, I1 OK |
| Concurrency sweep | 10,000 calls at 1, 2, 4, 8 and 16 workers, one thread: 3,178 to 3,334 calls/s, verdicts byte-identical at every count (I3) |
| LLM sample (`--llm-sample 140`, real `openai/gpt-oss-20b` on the Groq free plan; measured on the first submission, before the fix round) | 139 ambiguous family B turns, all decided: **agreement with the labels 0.950** (0.900–0.975), 39 TP, 3 FP, 4 FN, 93 TN. On those 137 calls, NEEDS_REVIEW fell from 69 to 0. Judge latency p50 0.6 s. The p95 of 57 s is time spent waiting in our own rate limiter: 7,000 tokens/min allows about 14 judged turns a minute |

100,000 calls a day is 1.2 calls a second, so one core has about 2,800× headroom and 8 threads about 12,000×. In-process, workers
share one thread, so adding workers adds no speed (the sweep); adding threads does (above). Past one machine, shard by callId (see SUBMISSION.md §7).
`bench.json` holds every trial, every thread count, every load step (with service time, source lag and queue figures) and the sweep.

## Live dashboard

`make dashboard`, then open http://127.0.0.1:8080 (locally: `npm run build && node dist/cli.js serve`). Both listen on this
machine only, because the page shows transcripts with customer names and numbers: Docker publishes the port on 127.0.0.1,
and `serve` binds 127.0.0.1 unless `--host` says otherwise.
The server audits the sample at full speed (add `--pace 20`, ms per call per worker, to watch it call by call) and streams each verdict over
server-sent events to a React app (React, Vite and Tailwind CSS, in `src/dashboard/web/`). The app shows:
- **Live status and KPIs:** calls audited, pass / fail / review shares, and mid-call interventions.
- **Policy breakdown:** per policy, a stacked FAIL/review bar with exact counts, an interventions count, and whether a rule or the semantic tier checks it.
- **Throughput and verdict mix:** calls audited per second with a hover crosshair, and the PASS / FAIL / REVIEW split.
- **Live calls:** the newest calls, filterable by verdict and searchable by call id.
- **Call drawer:** opens on a click. It shows the call's metadata, its findings (click one to jump to its turn), why it needs review, its interventions, and a chat-style transcript with each finding's evidence marked.
- **When the run ends:** accuracy per labelled set (families A–D, and the fixtures; it opens on the held-out family D), with 95% intervals drawn as bars, and the I1 conservation equation.

<p align="center"><img alt="A failing call opened from the list: its P7 finding, the mid-call intervention, and the transcript with the word that broke the rule marked" src="docs/screenshots/call-drawer.png" width="900"></p>

<p align="center"><sub>A call opened from the list: the P7 finding, its mid-call intervention, and the transcript with the evidence marked.</sub></p>

<p align="center"><img alt="Accuracy against ground truth for the sample's 2,000 family D calls: precision and recall per policy with 95% intervals" src="docs/screenshots/accuracy.png" width="900"></p>

<p align="center"><sub>Accuracy when the run ends, here for the sample's 2,000 held-out family D calls (the 20,000-call figures are in <a href="#results">Results</a>).</sub></p>

It opens in a light theme; the sun/moon button in the header switches to dark, and the choice is remembered in the browser. It works with the keyboard (Escape closes the drawer) and fits a phone screen.
Status colours always come with an icon and a label. The UI is bundled at build time into `dist/web`, so it adds no
runtime dependency and loads nothing from the network. Transcript text is only ever rendered as text.
For UI work, `npm run dev:web` runs Vite's dev server, which forwards `/events` and `/api` to a `serve` on port 8080.

## Invariants and tests

| Invariant | Guarantee | Test |
|---|---|---|
| I1 Conservation | ingested = verdicts + DLQ + duplicates; checked every run, exit 1 if broken | `tests/invariants/conservation.test.ts` |
| I2 Idempotency | a redelivered call gets one verdict; same callId with new content → DLQ | `tests/invariants/idempotency.test.ts` |
| I3 Determinism | byte-identical output across runs, concurrency 1 vs 8, Windows vs Linux | `tests/invariants/determinism.test.ts`; `make bench` checks it on 10,000 calls at 1–16 workers, across 5 trials at 1–8 threads, and under load against a batch run |
| I4 Irrevocability | a FAIL on a prefix of a call stays a FAIL on every extension | `tests/invariants/irrevocability.test.ts` |
| I5 Fail closed | an LLM error, timeout, 429, refusal or malformed answer gives NEEDS_REVIEW, never PASS | `tests/invariants/failClosed.test.ts` |
| I6 Evidence integrity | every quote is a substring of its turn; fabricated quotes are downgraded | `tests/invariants/evidence.test.ts` |
| I7 Label isolation | verdicts are identical with labels present, absent, corrupted, or passed with `--labels` (read only after the audit, to score it) | `tests/invariants/labelIsolation.test.ts` |
| I8 Robustness | arbitrary or malformed input never crashes a run (fuzzed with fast-check, including records in other shapes through the input adapter) | `tests/invariants/robustness.test.ts` |
| I9 Rate-limit safety | on a fake clock, the LLM limiter never exceeds RPM, TPM or the daily budget | `tests/invariants/rateLimit.test.ts` |

943 tests in 45 files: 10 invariant files (`tests/invariants/`), 32 unit files (`tests/unit/`) and 3 adversarial files (`tests/adversarial/`).
Shared helpers (fixture loaders, a fake clock, a mock LLM client, a crash-prone stand-in audit thread) live in `tests/support/`.
Metamorphic tests (`tests/invariants/metamorphic.test.ts`) check that inserting filler turns, adding ASR fillers, changing Hinglish
spellings, names or amounts leaves every verdict unchanged. `tests/adversarial/` holds 67 hand-written violations, near misses and injection attempts,
84 evasion calls (`tests/fixtures/evasion.jsonl`: disguised violations, their plain wording, real PANs and IDs, near misses),
and 22 labelled calls in other formats (`tests/fixtures/foreign/`), with 5 records the adapter must refuse. It also rewrites 367 documented calls as
chat messages and checks that the adapter rebuilds each one exactly, with the same findings (a P2 hit goes to review when no identity check is readable).
`tests/unit/` covers each normalizer, detector, pattern, tier and pipeline part (`r8Detectors.test.ts` holds a hand-written case and a near miss for each
rule the second fix round added; `disguise.test.ts` checks each disguise class, the known limits, and quotes under disguised text),
all four generator families, the metrics,
the thread pool (same outcomes as in-process; a crashed thread's calls go to the DLQ), the benchmark (trial statistics against
the t table and a coverage check, seeded Poisson arrival schedules, the load runner),
and the dashboard server. Tier 2 is tested only against a mock client and a local stand-in server: tests never call the real API.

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
src/generator/         seeded synthetic calls with ground truth: families A, B and C (development), D (held-out), ASR noise
src/normalize/         tokenizer with exact offsets and disguise folding, spoken numbers, Hinglish spelling variants
src/detectors/         one detector per signal: credentials, PII, account details, opt-out, AI disclosure, abuse, claims, injection
src/monitors/          Dwyer patterns as latched state machines, compiled from the policy catalog
src/policies/          the policy catalog and the P7/P8 exemplar banks
src/tiers/             tier 0 session, tier 1 lexical scorer, tier 2 judge with its rate limiter, evidence check
src/pipeline/          ingest (JSONL, .json, .txt, folders), input adapter, idempotency, queue, ledger, online audit, worker pool,
                       audit threads (auditWorker.ts, threadPool.ts), verdict rule
src/metrics/           latency percentiles, Wilson intervals, trial statistics, Poisson arrivals, load test, accuracy, run report, benchmarks
src/dashboard/         live dashboard: node:http server with server-sent events (server.ts) and the React app (web/)
tests/                 unit/, invariants/, adversarial/, fixtures/, support/
docs/screenshots/      dashboard screenshots used in this README (not part of the build)
.github/workflows/     CI: npm ci, typecheck, tests, Docker build and sample run (actions pinned by SHA)
```
