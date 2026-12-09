# llama.cpp v1.1.1-dev with Qwen4 and DFM Mimir PrefixLM support, built with Metal.
LLAMA_SERVER ?= ./.cache/llama.cpp-mimir/build-qwen4/bin/llama-server
MODEL_ROUTER ?= ./.cache/llama-swap/llama-swap
STRATA_PROFILE ?= qwen4-uncensored

KOKORO_DIR := $(abspath $(dir $(realpath $(lastword $(MAKEFILE_LIST))))../kokoro)
KOKORO_ENV := $(HOME)/local-models/.cache/kokoro-env
KOKORO_PYTHON := $(KOKORO_ENV)/bin/python

.PHONY: llamacpp model-router whisper kokoro kokoro-setup

llamacpp: model-router

model-router:
	@test -x "$(MODEL_ROUTER)"
	@$(MODEL_ROUTER) -config ./router.yaml -validate
	@strata runtime status --profile "$(STRATA_PROFILE)" --output json | \
		python3 -c 'import json, sys; s = json.load(sys.stdin); sys.exit(not (s.get("ok") and s.get("generation_ready") and s.get("state") == "ready"))' \
		|| strata runtime start --profile "$(STRATA_PROFILE)"
	@set -eu; \
	$(LLAMA_SERVER) \
		--host 127.0.0.1 \
		--models-preset ./preset.ini \
		--models-dir ./ \
		--models-memory-margin 4096 \
		--port 8084 \
		--cache-prompt \
		--ubatch-size 2048 \
		--batch-size 2048 \
		--flash-attn on \
		--cache-type-k q8_0 \
		--cache-type-v q8_0 \
		--webui-mcp-proxy \
		--gpu-layers 99 \
		--reasoning-preserve & \
	backend=$$!; \
	trap 'kill "$$backend" 2>/dev/null || true; wait "$$backend" 2>/dev/null || true' EXIT; \
	trap 'exit 130' INT; trap 'exit 143' TERM; \
	curl --retry 20 --retry-connrefused --retry-delay 1 --max-time 2 --silent --fail \
		http://127.0.0.1:8084/health >/dev/null; \
	$(MODEL_ROUTER) -config ./router.yaml -listen 127.0.0.1:8080

kokoro: kokoro-setup
	@"$(KOKORO_PYTHON)" "$(KOKORO_DIR)/server.py" --models-dir "$(CURDIR)" --port 8082

kokoro-setup:
	@test -x "$(KOKORO_PYTHON)" || uv venv --python 3.12 "$(KOKORO_ENV)"
	@uv pip sync --python "$(KOKORO_PYTHON)" "$(KOKORO_DIR)/requirements.lock"
	@"$(KOKORO_PYTHON)" "$(KOKORO_DIR)/server.py" --download --models-dir "$(CURDIR)"

whisper:
	@command -v whisper-server >/dev/null && test -f ggml-large-v3-turbo.bin || { \
		echo "Whisper server or large-v3-turbo model missing" >&2; exit 1; \
	}
	@echo "Starting whisper-server on port 8081 with large-v3-turbo + Metal..."
	@whisper-server -m ./ggml-large-v3-turbo.bin --port 8081 -l da -t 2 -bs 1 -bo 1 -nf
