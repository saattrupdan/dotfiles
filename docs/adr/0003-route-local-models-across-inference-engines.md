# 0003: Route local models across inference engines

- Status: Accepted
- Date: 2026-12-09

## Context

Local clients use the model router at `127.0.0.1:8080`. Qwen4 now runs on
Strata with MTP and vision, while the coding and embedding models still need
llama.cpp. The native llama.cpp router cannot proxy an external inference server.
Existing client URLs and model IDs must keep working.

## Options considered

- Configure each client with separate engine URLs: duplicates routing configuration
  and changes existing clients.
- Add external-server support to the llama.cpp fork: introduces a custom protocol
  integration and ongoing maintenance.
- Place llama-swap in front of both existing servers: adds one standalone binary
  and configuration file without changing either inference engine.

## Decision

Use llama-swap on loopback port 8080. Its peer routes point to Strata on port 8083
and the native llama.cpp router on port 8084. Pinned selectors preserve the four
existing public model IDs. `qwen4-35b-a3b-vision` selects Strata model
`qwen4-35b-a3b-uncensored`; the other selectors retain their llama.cpp models.

The deployed `~/local-models/router.yaml` links to
`agentic/llamacpp/router.yaml`. Both `make model-router` and the existing
`make llamacpp` entry point start the saved Strata runtime, then supervise the
llama.cpp router and llama-swap. Model weights, converted packs, installed binaries
and Strata runtime state remain outside Git.

## Consequences

Clients keep their existing API URL and model names. Strata retains MTP, vision
and its configured context capacity. The native llama.cpp presets remain the
authority for the coding and embedding backends.

The front router also lists qualified peer model IDs. Its UI replaces the native
llama.cpp router UI at port 8080; the native UI remains on port 8084. Nonstandard
llama.cpp management APIs are not promised through the front router.

All three servers bind only to loopback. The front router allows browser access
only from its localhost origins. Request capture is disabled in llama-swap.
Stopping the foreground router also stops its llama.cpp child; Strata is an
independently owned persistent runtime and is stopped with
`strata runtime stop --profile qwen4-uncensored`. Avoid loading the Qwen4
llama.cpp fallback beside Strata, since both copies compete for unified memory.
