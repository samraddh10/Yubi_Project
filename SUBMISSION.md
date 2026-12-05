**Submission Header:** Problem 4 – AI Voice Agent Safety & Invariant Verification

**Candidate Name:** Samraddh Pratap Singh

**Institution & Roll Identifier:** VIT-AP University | 23BCE8148

**GitHub Repository Link:** https://github.com/samraddh10/Yubi_Project

**Target Commit Hash:** `7dd01f1729d421874e1b38e0bd86b93a25a69c5a` (the next commit changes only this line)

## 1. Problem Definition
A lender's AI voice agents make 100,000 calls a day under hard rules: disclose being an AI, verify identity before account details, never request credentials or read out full identifiers, honour opt-outs, call 08:00–19:00 customer-local time, never threaten or mislead. The auditor must flag breaches with evidence, stop critical ones mid-call, and never lose, double-audit or wrongly pass a call.

## 2. Solution Approach with Use Case
1. Transcripts stream in, live or after the call.
2. Each call gets PASS, FAIL or NEEDS_REVIEW, with policy, turn and verbatim quote per finding.
3. Live, a P2/P3/P4/P7 breach raises an intervention on that turn.
4. Ambiguous turns go to an optional LLM judge or a human.

Trade-offs: deterministic monitors for hard rules (auditable, microseconds per turn); an LLM only where meaning matters. Fail closed: uncertainty costs reviewer time, never a missed breach.

## 3. User Interface Design
CLI summaries and accuracy tables; `make dashboard` serves a live React console with KPIs and evidence-highlighted transcripts.

## 4. System Architecture & Technical Approach
Each policy is a Dwyer pattern, compiled from a declarative catalog into a latched state machine.

Pipeline: streaming reader → zod validation (invalid → DLQ) → idempotency (callId + content hash) → bounded queue → workers (optionally N threads) → evidence check → verdict. Batch replays the online path.
- **Tier 0 (P1–P8):** spoken-number and Hinglish normalization; negation-scoped detectors.
- **Tier 1 (P7/P8 backup):** character 3–5-gram TF-IDF cosine against exemplars written from policy text; a P8 hit also needs a claim marker.
- **Tier 2:** Groq `gpt-oss-20b` judges a ±2-turn window behind a rate limiter and circuit breaker.
- **Input adapter:** maps other shapes (`role`/`content`, plain text) with tagged, fail-closed defaults.

## 5. Invariants, Concurrency & Edge Conditions
Tested in `tests/invariants/`:
- **I1 Conservation:** ingested = verdicts + DLQ + duplicates, every run.
- **I2 Idempotency:** one verdict per redelivery; conflicting content → DLQ.
- **I3 Determinism:** byte-identical output at 1–16 workers, 1–8 threads, Windows and Linux.
- **I4 Irrevocability:** prefix-closed monitors never retract a mid-call FAIL.
- **I5 Fail closed:** any LLM failure gives NEEDS_REVIEW, never PASS.
- **I6 Evidence:** every quote is a substring of its turn.
- **I7–I9:** labels never affect verdicts; fuzzed input never crashes; the limiter never exceeds quota.

Edge cases: 67 adversarial calls (prompt injection, negated threats, masked numbers, the 19:00:00 boundary), 22 calls in other formats, +05:45 and DST timestamps, metamorphic tests. 943 tests pass, also in CI.
Evasion: zero-width, look-alike, full-width, stretched or spelled-out words read as plain: 40/45 violations caught (was 9; leetspeak not), no near-miss FAIL.

## 6. Empirical Benchmarks & Performance Metrics
Linux container, Node 22.23.5, i9-13980HX, seed 42, tier 2 off unless noted. Synthetic families of 50,000 calls (D: 20,000); precision/recall, 95% Wilson intervals.
- **Throughput (5 trials × 20k calls):** median 3,236 calls/s, 95% interval 3,097–3,250, CV 2.0%; 4.44× (4.27–4.77) on 8 threads; per turn p99 104 µs.
- **Open-loop Poisson load:** 1,000× production (1,157 calls/s): p99 2.1 ms arrival-to-verdict; a 0.5 s burst at 10,000× clears in 1.2 s on one core, 1 ms on 8 threads; I1 intact.
- **A (development):** 1.000/0.985.
- **B, C:** held-out 0.405/0.754, 0.690/0.736; after their fix rounds: 0.992/0.954, 1.000/1.000.
- **D (held-out, written before C's fix round):** 0.991 (0.988–0.993) / 0.895 (0.888–0.902), previous build 0.704/0.843; P7/P8 recall 0.50/0.70. Not blind (same session): one C-derived rule cleared all previous-build D false alarms; without it, 0.718/0.895.
- **LLM judge:** 0.950 agreement (0.900–0.975), 139 turns, before the rounds.
- **`make run`:** cold build and run, 39 s.

## 7. Trade-Off Analysis & Scalability Limits
- **Rules and lexical tier 1:** deterministic, explainable and precise (≥ 0.97 per policy on D), but miss new phrasings.

At 10× (12 calls/s), CPU is ample. Bottlenecks:
1. **Memory, single point of failure:** verdicts, the idempotency map and latency samples (546 MB per 150k calls). Fix: callId-partitioned Redis Streams, `SET NX` idempotency with TTL, verdicts streamed to Postgres.
2. **Open-vocabulary recall vs judge quota:** judging every P7/P8 turn exceeds the free plan's 1,000 calls/day. An embedding tier 1 failed its pre-registered test; next: a self-hosted judge.

## 8. AI Assistance Audit Log
Tool: Claude Code (Claude Opus) for design, code and tests.
- Tier 1 scored margins ≤ 0.025 as clean, so the P7 rule's own example threat passed (n-grams cannot see "never"). Fix: near-ties go to review.
- The first P7 detector draft reused a shared negation helper, so the customer's "don't" in "if you don't pay, we'll inform your employer" cancelled the threat. Fix: the negator must sit between agent and verb.
