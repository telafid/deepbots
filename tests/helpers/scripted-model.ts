import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";

export type ScriptedTurn = { toolCalls?: Array<{ name: string; args: object }>; text?: string };

/**
 * Deterministic chat model for agent tests. Returns one AIMessage per call, in order.
 * `bindTools` returns the same instance and remembers the bound tool names, so
 * `seenTools[i]` is the list of tool names the model was shown on call i.
 */
export class ScriptedModel extends BaseChatModel {
  seenTools: string[][] = [];
  private bound: string[] = [];
  private turn = 0;
  private callSeq = 0;
  /** Distinct per instance: two models on one checkpointed thread must not reuse message ids. */
  private readonly instance = Math.random().toString(36).slice(2, 8);

  constructor(private readonly turns: ScriptedTurn[]) {
    super({});
  }

  _llmType(): string {
    return "scripted";
  }

  override bindTools(tools: unknown[]): any {
    this.bound = tools.map((t: any) => t?.name ?? t?.function?.name ?? String(t));
    return this;
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    this.seenTools.push([...this.bound]);
    const t = this.turns[this.turn] ?? { text: "" };
    this.turn++;
    const text = t.text ?? "";
    const message = new AIMessage({
      content: text,
      id: `scripted-${this.instance}-${this.turn}`,
      tool_calls: t.toolCalls?.map((c) => ({
        name: c.name,
        args: c.args as Record<string, unknown>,
        id: `call-${this.instance}-${++this.callSeq}`,
        type: "tool_call" as const,
      })),
    });
    return { generations: [{ text, message }] };
  }
}

export const scriptedModel = (turns: ScriptedTurn[]): ScriptedModel => new ScriptedModel(turns);
