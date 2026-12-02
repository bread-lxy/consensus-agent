# Cloud RSI execution

## Goal

Run complete RSI from the shared cloud website using existing free resources. No local Docker, personal-computer worker, paid provisioning, or large real-model experiments. Preserve latest main and ordinary research.

## Context and constraints

- Base: main c092d8a; separate branch codex/cloud-rsi-execution.
- Render existing service: Free, 750 shared instance hours/month; no card, $0 credit balance. Read-only billing verification on 2026-12-02.
- Existing HyperAgents worker requires filesystem, subprocess tools and JSON-RPC to the trusted model/tool host.
- Render Sandboxes is separately billed and therefore excluded under the current zero-additional-cost constraint.
- GitHub Actions is reserved for application development/test CI, not public application compute.

## Evaluation before implementation

Deploy a bounded, no-input capability probe to an independent Free Render service. Verify user and container namespaces, chroot, seccomp and relevant kernel support. Do not execute candidate code without a verified isolation boundary. Keep the production research service unchanged during the probe.

## Verification required

Account isolation; approved host calls only; frozen evaluation data; finite time, memory and output; cancellation and process cleanup; restart handling and cumulative budgets; deployment packaging; a small synthetic task and improvement round trip. CI uses disposable services and synthetic model responses. Do not claim research improvement from these checks.
