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

bench: build
	docker run --rm $(IMAGE) bench

dashboard: build
	docker run --rm -p 8080:8080 $(ENV_FLAGS) $(IMAGE) serve

clean:
	-docker image rm $(IMAGE) $(IMAGE):build
	rm -rf dist out
