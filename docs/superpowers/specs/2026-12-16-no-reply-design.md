# NO_REPLY: silent automation runs

## Intent

A bot that runs on a schedule often checks something and finds nothing worth reporting. Today every run posts its reply to the automation's webhook, so the receiver gets noise ("nothing new") on every slot. The bot needs a way to stay silent.

## Decision

When a scheduled run ends with status `ok` and its final reply, trimmed, is exactly `NO_REPLY`, `Scheduler.deliver` does not post the webhook. The run is still recorded as `ok` (the outcome is settled before delivery, so the failure counter resets as usual). Instead of the post, the scheduler appends one audit row `kind: "automation_delivery"`, `decision: "suppressed"`, `reason: "NO_REPLY"`, `args: { automationId }`. The row carries no bot text, so there is nothing to mask. Any other reply (including `NO_REPLY extra text`, or a different case) is delivered as before. The architect prompt tells automation bots that they may answer `NO_REPLY`.

`RunOutcome.reply` already carries the final text; no type changes.

## Out of scope

- No new capability: the token only removes an outbound action, it never adds one.
- No suppression for chat or API runs, which have no webhook.
- No suppression for `error`, `expired` or `waiting_approval` outcomes: the operator should hear about those.
- No fuzzy matching (case, punctuation, a token inside a longer reply).

## Risks

- A prompt-injected bot could answer `NO_REPLY` to hide a result. It could already send any misleading text; the audit row keeps the suppression visible to the operator.
- A bot that means to report something but answers only `NO_REPLY` loses that report. Exact matching keeps this narrow.
