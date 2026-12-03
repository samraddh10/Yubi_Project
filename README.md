# Voice Agent Safety & Invariant Verification

Yubi Engineering Campus Challenge, **Problem 4**: a framework that continuously audits autonomous voice agents
(100,000 calls a day) for policy violations and safety breaches.

> Status: project skeleton. The audit pipeline, tests and benchmarks are being built.

## Run it (one command)

```sh
make run
```

Without `make`:

```sh
docker build -t voice-agent-audit . && docker run --rm voice-agent-audit run
```

## Tests

```sh
make test          # inside Docker
npm ci && npm test # locally, Node >= 22.9
```
