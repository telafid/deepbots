import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "../store/store.ts";
import { Icon } from "./Icon.tsx";

type Props = {
  agentId: string;
  agentName: string;
  /** When set, the composer is locked and shows this phrase. */
  lockedReason?: string;
  onSend: (text: string) => void;
};

export function Composer({ agentId, agentName, lockedReason, onSend }: Props) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const seed = useStore((s) => s.seed);
  const locked = !!lockedReason;

  useEffect(() => {
    if (!seed || seed.id !== agentId) return;
    setText(seed.text);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [seed, agentId]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const submit = () => {
    const t = text.trim();
    if (!t || locked) return;
    onSend(t);
    setText("");
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className={`composer${locked ? " is-locked" : ""}`}>
      <textarea
        ref={ref}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        disabled={locked}
        placeholder={locked ? `${lockedReason}…` : `Escreva para ${agentName}`}
        aria-label={`Mensagem para ${agentName}`}
      />
      <button type="button" className="send" onClick={submit} disabled={locked || !text.trim()} aria-label="Enviar">
        <Icon name="arrowUp" size={18} />
      </button>
    </div>
  );
}
