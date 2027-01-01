import type { ReactNode } from "react";
import { ruleText, type AgentRule } from "../lib/agent-rules.ts";
import { useListFilter } from "./ListFilter.tsx";

/** The rules in words, the owner's own first. A rule another one always answers before says so. */
export function AgentRuleList({ rules, action }: { rules: AgentRule[]; action: (r: AgentRule, text: string) => ReactNode }) {
  const { shown, search, more } = useListFilter([...rules].sort((a, b) => Number(a.from_set) - Number(b.from_set) || b.id - a.id), "Find a rule", (r) => `${ruleText(r)} ${r.note ?? ""}`);
  return (
    <>
      {search}
      <ul className="line-list">
        {shown.map((r) => {
          const first = rules.find((o) => o.id === r.silenced_by);
          const notes = [
            ...(r.from_set ? ["From the ready-made choice"] : []),
            ...(r.note === null ? [] : [r.note]),
            ...(first === undefined ? [] : [`Has no effect, because this one always comes first: ${ruleText(first)}`]),
          ];
          return (
            <li key={r.id}>
              <span>
                {ruleText(r)}
                {notes.length > 0 && <span className="muted small line-sub">{notes.join(" · ")}</span>}
              </span>
              {action(r, ruleText(r))}
            </li>
          );
        })}
      </ul>
      {more}
    </>
  );
}
