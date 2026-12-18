import { context, createContextKey, trace, type Context, type Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { startNodeSdk } from "@opentelemetry/sdk-node";
import {
  BatchSpanProcessor, SimpleSpanProcessor,
  type ReadableSpan, type Span, type SpanExporter, type SpanProcessor,
} from "@opentelemetry/sdk-trace";

export const SERVICE_NAME = "deepbots";

type BotContext = { botId: string; runId: string };
const BOT_CONTEXT_KEY = createContextKey("deepbots.bot");

/** Runs `fn` with the bot and run ids attached to the active context. */
export function withBotContext<T>(botId: string, runId: string, fn: () => Promise<T>): Promise<T> {
  const ctx = context.active().setValue(BOT_CONTEXT_KEY, { botId, runId } satisfies BotContext);
  return context.with(ctx, fn);
}

/** Copies the bot context onto every span at start, whichever tracer created it. */
export class BotIdSpanProcessor implements SpanProcessor {
  onStart(span: Span, parentContext: Context): void {
    const bot = (parentContext.getValue(BOT_CONTEXT_KEY) ?? context.active().getValue(BOT_CONTEXT_KEY)) as BotContext | undefined;
    if (!bot) return;
    span.setAttribute("bot.id", bot.botId);
    span.setAttribute("deepbots.run_id", bot.runId);
  }
  onEnd(_span: ReadableSpan): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}

export type Telemetry = { tracer: Tracer; forceFlush(): Promise<void>; shutdown(): Promise<void> };

let active: Telemetry | undefined;

/**
 * Starts the OpenTelemetry SDK once per process. A second call before `shutdown()` returns the
 * running instance. Without `cfg.exporter`, spans go to `${endpoint}/v1/traces` over OTLP/HTTP.
 */
export function startTelemetry(cfg: { endpoint: string; exporter?: SpanExporter }): Telemetry {
  if (active) return active;
  const exporterProcessor = cfg.exporter
    ? new SimpleSpanProcessor({ exporter: cfg.exporter })
    : new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${cfg.endpoint.replace(/\/+$/, "")}/v1/traces` }) });
  const sdk = startNodeSdk({
    resourceAttributes: { "service.name": SERVICE_NAME },
    // Order matters: the bot.id processor must stamp the span before the exporter processor sees it end.
    spanProcessors: [new BotIdSpanProcessor(), exporterProcessor],
    logLevel: "warn",
  });
  const handle: Telemetry = {
    tracer: trace.getTracer(SERVICE_NAME),
    // Export is async (resource detection), so tests and short-lived CLIs flush before reading or exiting.
    forceFlush: () => exporterProcessor.forceFlush(),
    async shutdown() {
      if (active !== handle) return;
      active = undefined;
      await sdk.shutdown();
      trace.disable();
      context.disable();
    },
  };
  active = handle;
  return handle;
}
