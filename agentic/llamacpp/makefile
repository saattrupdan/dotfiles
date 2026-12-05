# llama.cpp v1.1.1-dev with Qwen4 and DFM Mimir PrefixLM support, built with Metal.
LLAMA_SERVER ?= ./.cache/llama.cpp-mimir/build-qwen4/bin/llama-server

KOKORO_DIR := $(abspath $(dir $(realpath $(lastword $(MAKEFILE_LIST))))../kokoro)
KOKORO_ENV := $(HOME)/local-models/.cache/kokoro-env
KOKORO_PYTHON := $(KOKORO_ENV)/bin/python

.PHONY: llamacpp whisper kokoro kokoro-setup

llamacpp:
	@$(LLAMA_SERVER) \
		--host 127.0.0.1 \
		--models-preset ./preset.ini \
		--models-dir ./ \
		--models-memory-margin 4096 \
		--port 8080 \
		--cache-prompt \
		--ubatch-size 2048 \
		--batch-size 2048 \
		--flash-attn on \
		--cache-type-k q8_0 \
		--cache-type-v q8_0 \
		--webui-mcp-proxy \
		--gpu-layers 99 \
		--reasoning-preserve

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
