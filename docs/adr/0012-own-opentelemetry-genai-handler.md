# 12. Emit OpenTelemetry GenAI spans with our own handler

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

Traces must show the input, output, tokens and cost of each model call, with secrets masked. OpenInference and the LangSmith bridge use other attribute names.

## Decision

Write the LangChain callback handler in this repository, following the OpenTelemetry GenAI convention: `invoke_agent`, `chat` and `execute_tool` spans with `gen_ai.*` attributes. Read the cost from the gateway's `x-litellm-response-cost` header and match it to the reply by completion id.

## Consequences

- Masking and size limits apply to every text attribute, because deepbots writes them itself.
- deepbots must follow changes in the convention by hand.
- Without the LiteLLM header, a span has no cost and the run metrics show `null`.
- Telemetry is best effort. The audit stays the record.

Sources: `src/telemetry/genai.ts`, `src/telemetry/cost.ts`, `src/telemetry/text.ts`, `AGENTS.md`.
