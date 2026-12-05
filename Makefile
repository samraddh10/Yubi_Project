IMAGE ?= voice-agent-audit
# Pass the Groq key into the container only when it is set; without it the LLM tier stays off.
ENV_FLAGS := $(if $(GROQ_API_KEY),-e GROQ_API_KEY -e GROQ_MODEL,)

.PHONY: run build test bench dashboard clean

## One command: build the image and run the end-to-end audit on sample data.
run: build
	docker run --rm $(ENV_FLAGS) $(IMAGE) run

build:
	docker build -t $(IMAGE) .

## Run the full test suite (unit, invariant, adversarial) inside the build stage.
test:
	docker build --target build -t $(IMAGE):build .
	docker run --rm $(IMAGE):build npx vitest run

## 100k-call stress run, 5 repeated trials with 95% intervals, concurrency sweep (I3 at scale), open-loop Poisson load test.
## Add the LLM sample with: make bench BENCH_FLAGS="--llm-sample 140"
bench: build
	docker run --rm --init $(ENV_FLAGS) $(IMAGE) bench $(BENCH_FLAGS)

## Live dashboard on http://127.0.0.1:8080 (Ctrl+C to stop). The port is published on this machine only:
## the page shows transcripts, which hold customer names and numbers.
dashboard: build
	docker run --rm --init -it -p 127.0.0.1:8080:8080 $(IMAGE) serve --host 0.0.0.0

clean:
	-docker image rm $(IMAGE) $(IMAGE):build
	rm -rf dist out
