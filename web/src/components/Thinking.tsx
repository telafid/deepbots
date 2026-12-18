import { useState } from "react";
import type { ToolStep } from "../lib/conversation.ts";
import { formatDuration, plural } from "../lib/format.ts";
import { useNow } from "../lib/useNow.ts";
import { Avatar } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";
import { ToolList } from "./ToolRow.tsx";

/** A run in progress: the agent's avatar breathes, the current tool shows, steps open on demand. */
export function Thinking({ agentId, since, tools }: { agentId: string; since: string; tools: ToolStep[] }) {
  const now = useNow(1000);
  const [open, setOpen] = useState(false);
  const running = [...tools].reverse().find((t) => t.state === "running");

  return (
    <div className="thinking">
      <div className="thinking-bar">
        <span className="thinking-av" aria-hidden="true">
          <Avatar id={agentId} size={28} />
        </span>
        <span className="thinking-label" role="status" aria-live="polite">
          {running ? (
            <>
              usando <code>{running.tool}</code>
            </>
          ) : tools.length ? (
            `pensando · ${plural(tools.length, "passo", "passos")}`
          ) : (
            "lendo a mensagem"
          )}
        </span>
        <span className="num muted">{formatDuration(now - Date.parse(since))}</span>
        {tools.length > 0 && (
          <button type="button" className="ghost-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "ocultar passos" : "ver passos"}
            <Icon name="chevronDown" size={12} className={open ? "chev is-up" : "chev"} />
          </button>
        )}
      </div>
      {open && <ToolList steps={tools} />}
    </div>
  );
}
