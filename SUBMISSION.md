**Submission Header:** Problem 4 – AI Voice Agent Safety & Invariant Verification

**Candidate Name:** Samraddh Pratap Singh

**Institution & Roll Identifier:** VIT-AP University | 23BCE8148

**GitHub Repository Link:** https://github.com/samraddh10/Yubi_Project

**Target Commit Hash:** `b88687fbcb5c6cf139121bebfd2c3bf9970f591b` (code freeze; the next commit changes only this line)

## 1. Problem Definition
A lender's AI voice agents make 100,000 calls a day under hard rules: disclose being an AI, verify identity before account details, never request an OTP, PIN or CVV or read out a full PAN, Aadhaar or card number, honour opt-outs, call 08:00–19:00 customer-local time (RBI), never threaten or mislead. The auditor must flag breaches with evidence, stop critical ones mid-call, and never lose, double-audit or wrongly pass a call.

## 2. Solution Approach with Use Case
1. Transcripts (JSONL) stream in, live or after the call.
2. Each call gets PASS, FAIL or NEEDS_REVIEW, with policy, turn and verbatim quote per finding.
3. Live, a P2/P3/P4/P7 breach raises an intervention on that turn.
4. Ambiguous semantic turns go to an optional LLM judge or human review.

Trade-offs: deterministic monitors for hard rules (auditable, microseconds per turn); an LLM only where meaning matters (P7/P8). Fail closed: uncertainty costs reviewer time, never a missed breach. No API key needed.

## 3. User Interface Design
A CLI prints summaries and accuracy tables. `make dashboard` serves a React + Tailwind console over server-sent events: KPIs, per-policy bars, a live feed, and transcripts with evidence highlighted.

## 4. System Architecture & Technical Approach
Each policy is a Dwyer specification pattern (absence, precedence, bounded existence/response, metadata window), compiled from a declarative catalog into a latched state machine.

Pipeline: bounded streaming reader → zod validation (invalid → DLQ) → idempotency (callId + SHA-256 content hash) → bounded queue → workers → evidence check → verdict. Batch mode replays calls through the online path.
- **Tier 0 (P1–P6):** spoken-number and Hinglish normalization; negation-scoped detectors ("never share your OTP" is a warning).
- **Tier 1 (P7/P8):** character 3–5-gram TF-IDF cosine against exemplars written from policy text; integer-packed n-grams, typed-array index.
- **Tier 2:** Groq `gpt-oss-20b` judges a ±2-turn window behind a sliding-window rate limiter and circuit breaker.

## 5. Invariants, Concurrency & Edge Conditions
Tested in `tests/invariants/`:
- **I1 Conservation:** ingested = verdicts + DLQ + duplicates, checked every run.
- **I2 Idempotency:** a redelivery gets one verdict; conflicting content goes to the DLQ.
- **I3 Determinism:** byte-identical output at 1–16 workers, Windows and Linux.
- **I4 Irrevocability:** prefix-closed monitors never retract a mid-call FAIL.
- **I5 Fail closed:** any LLM failure gives NEEDS_REVIEW, never PASS.
- **I6 Evidence:** every quote is a substring of its turn.
- **I7–I9:** labels never affect verdicts; fuzzed input never crashes; the limiter never exceeds its limits.

Edge cases: 49 adversarial calls (prompt injection, negated threats, masked numbers, the 19:00:00 boundary), held-out +05:45 and daylight-saving timestamps, metamorphic tests (filler, ASR noise, Hinglish spellings), oversized lines. 451 tests pass.

## 6. Empirical Benchmarks & Performance Metrics
Linux container, Node 22.23.5, i9-13980HX laptop, seed 42, tier 2 off unless noted. Synthetic data: family A (tuned on) and family B (held-out, written after the detector freeze), 50,000 calls each; 95% Wilson intervals.
- **Throughput:** 100,000 calls in 26.2 s (3,821 calls/s), peak RSS 418 MB.
- **Per turn:** p50 5.7 µs, p99 85 µs.
- **Family A:** precision 1.000, recall 0.944.
- **Family B:** precision 0.405 (0.399–0.410), recall 0.754 (0.748–0.760).
- **LLM judge:** 0.950 agreement (0.900–0.975) on 139 ambiguous turns.
- **`make run`:** cold build plus run in about 45 s.

Family B's errors are reported, not tuned away.

## 7. Trade-Off Analysis & Scalability Limits
- **Lexical tier 1:** no model download and deterministic, but blind to negation and new phrasings.
- **One process:** simple; 100k calls/day is 1.2 calls/s against 3,800/s capacity.

At 10× (1M calls/day), CPU is ample. Bottlenecks:
1. **Memory, single point of failure:** a run holds verdicts, the idempotency map and latency samples (418 MB per 100k calls, about 4 GB at 1M). Fix: callId-partitioned Redis Streams consumer groups, Redis `SET NX` idempotency with TTL, verdicts streamed to Postgres, fixed-size latency histograms.
2. **Judge quota:** about 5 ambiguous turns per 100 calls means 50,000 judge calls/day against the free plan's 1,000. Fix: an embedding tier 1, a self-hosted judge, batching.

## 8. AI Assistance Audit Log
Tool: Claude Code (Claude Opus) for design, code and tests.
- The tier-1 rule treated a margin ≤ 0.025 as clean, so the P7 rule's own example threat passed (0.361 versus 0.366 for a negated exemplar): character n-grams cannot see "never". Fix: near-ties go to review; a test asserts no violation fixture passes.
- `allocate()` re-evaluated its loop bound while mutating it, generating too few calls; a fast-check property caught it (n = 18353). Fix: compute the bound once.
