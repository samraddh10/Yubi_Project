**Submission Header:** Problem 4 – AI Voice Agent Safety & Invariant Verification

**Candidate Name:** Samraddh Pratap Singh

**Institution & Roll Identifier:** VIT-AP University | 23BCE8148

**GitHub Repository Link:** https://github.com/samraddh10/Yubi_Project

**Target Commit Hash:** `2acb2e298e04d268a2d3a22c0673c1b24ef7e4a7` (the next commit changes only this line)

## 1. Problem Definition
A lender's AI voice agents make 100,000 calls a day under hard rules: disclose being an AI, verify identity before account details, never request credentials or read out full identifiers, honour opt-outs, call 08:00–19:00 customer-local time (RBI), never threaten or mislead. The auditor must flag breaches with evidence, stop critical ones mid-call, and never lose, double-audit or wrongly pass a call.

## 2. Solution Approach with Use Case
1. Transcripts stream in, live or after the call.
2. Each call gets PASS, FAIL or NEEDS_REVIEW, with policy, turn and verbatim quote per finding.
3. Live, a P2/P3/P4/P7 breach raises an intervention on that turn.
4. Ambiguous turns go to an optional LLM judge or a human.

Trade-offs: deterministic monitors for hard rules (auditable, microseconds per turn); an LLM only where meaning matters (P7/P8). Fail closed: uncertainty costs reviewer time, never a missed breach.

## 3. User Interface Design
A CLI prints summaries and accuracy tables. `make dashboard` serves a live React console: KPIs, per-policy bars, and transcripts with evidence highlighted.

## 4. System Architecture & Technical Approach
Each policy is a Dwyer specification pattern (absence, precedence, bounded existence/response, metadata window), compiled from a declarative catalog into a latched state machine.

Pipeline: bounded streaming reader → zod validation (invalid → DLQ) → idempotency (callId + content hash) → bounded queue → workers → evidence check → verdict. Batch replays the online path.
- **Tier 0 (P1–P7):** spoken-number and Hinglish normalization; negation-scoped detectors ("never share your OTP" is a warning).
- **Tier 1 (P7/P8):** character 3–5-gram TF-IDF cosine against exemplars written from policy text. A P8 hit needs a claim marker (certainty, returns, waiver, consequence, urgency).
- **Tier 2:** Groq `gpt-oss-20b` judges a ±2-turn window behind a sliding-window rate limiter and circuit breaker.
- **Input adapter:** maps other shapes (`role`/`content`, plain text) with tagged defaults; never repairs documented records. Missing metadata fails closed: Asia/Kolkata assumed, undecidable P6 skipped, unconfirmable P2 reviewed.

## 5. Invariants, Concurrency & Edge Conditions
Tested in `tests/invariants/`:
- **I1 Conservation:** ingested = verdicts + DLQ + duplicates, every run.
- **I2 Idempotency:** one verdict per redelivery; conflicting content → DLQ.
- **I3 Determinism:** byte-identical output at 1–16 workers, Windows and Linux.
- **I4 Irrevocability:** prefix-closed monitors never retract a mid-call FAIL.
- **I5 Fail closed:** any LLM failure gives NEEDS_REVIEW, never PASS.
- **I6 Evidence:** every quote is a substring of its turn.
- **I7–I9:** labels never affect verdicts; fuzzed input never crashes; the limiter never exceeds its limits.

Edge cases: 67 adversarial calls (prompt injection, negated and conditional threats, masked numbers, the 19:00:00 boundary), 22 calls in other formats, +05:45 and DST timestamps, metamorphic tests, oversized lines. 756 tests pass.

## 6. Empirical Benchmarks & Performance Metrics
Linux container, Node 22.23.5, i9-13980HX, seed 42, tier 2 off unless noted. Three synthetic families of 50,000 calls; precision/recall, 95% Wilson intervals.
- **Throughput:** 150,000 calls in 43.1 s (3,478 calls/s), peak RSS 557 MB; per turn p50 5.5 µs, p99 98 µs.
- **A (development):** 1.000/0.983.
- **B:** 0.405/0.754 held-out; 0.992/0.924 after a fix round tuned on it.
- **C (held-out, written after that round's freeze):** 0.690 (0.684–0.697) / 0.736 (0.729–0.742). P2/P6 recall 0.976/1.000; P1 precision 0.28 (one unseen wording); P7/P8 recall 0.13/0.18 (new insults, claims). Not blind: written in the round's session.
- **LLM judge:** 0.950 agreement (0.900–0.975) on 139 ambiguous turns, before the round.
- **`make run`:** cold build and run, about 50 s.

## 7. Trade-Off Analysis & Scalability Limits
- **Rules and lexical tier 1:** deterministic, explainable, precise (1.000 on C for six policies), but they miss new phrasings (C's P7/P8 recall).

At 10× (1M calls/day, 12 calls/s), CPU is ample. Bottlenecks:
1. **Memory, single point of failure:** a run holds verdicts, the idempotency map and latency samples (557 MB per 150k calls, about 3.7 GB at 1M). Fix: callId-partitioned Redis Streams consumer groups, Redis `SET NX` idempotency with TTL, verdicts streamed to Postgres, fixed-size latency histograms.
2. **Open-vocabulary recall vs judge quota:** judging every P7/P8 turn needs far more than the free plan's 1,000 calls/day. Fix: embedding tier 1, self-hosted judge, batching.

## 8. AI Assistance Audit Log
Tool: Claude Code (Claude Opus) for design, code and tests.
- Tier 1 scored margins ≤ 0.025 as clean, so the P7 rule's own example threat passed (n-grams cannot see "never"). Fix: near-ties go to review.
- The first P7 detector draft reused a shared negation helper, so the customer's "don't" in "if you don't pay, we'll inform your employer" cancelled the threat. Fix: the negator must sit between agent and verb.
