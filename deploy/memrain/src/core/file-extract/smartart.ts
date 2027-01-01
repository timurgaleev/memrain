/**
 * The text of a SmartArt diagram (`ppt/diagrams/dataN.xml`): an org chart, a
 * process, a cycle. Its items are a flat list, and the connections between
 * them give the hierarchy and the order.
 */
import type { TextBudget } from "./budget.ts";
import { attr, walkXml } from "./xml.ts";

const MAX_LIST_INDENT = 6;

interface Link {
  childId: string;
  order: number;
  /** The arrows of the connection; text typed on one follows its item. */
  arrows: string[];
}

/**
 * The diagram as the lines of a nested list. An item no connection reaches is
 * still listed, so no text is lost to an unusual file.
 */
export function smartArtLines(xml: string, budget: TextBudget): string[] {
  const textOf = new Map<string, string[]>();
  const items: string[] = [];
  const documents: string[] = [];
  const childrenOf = new Map<string, Link[]>();
  const linked = new Set<string>();
  let point: string[] | null = null;
  let line = "";
  let inText = 0;
  walkXml(xml, {
    open: (name, attrs) => {
      if (name === "pt") {
        const id = attr(attrs, "modelId") ?? `#${textOf.size}`;
        const type = attr(attrs, "type") ?? "node";
        // `pres` points only describe the layout; `node` and `asst` (an org chart's assistant) are the items.
        point = type === "pres" || type === "doc" ? null : [];
        if (type === "doc") documents.push(id);
        if (point) textOf.set(id, point);
        if (type === "node" || type === "asst") items.push(id);
      } else if (name === "t") {
        inText++;
      } else if (name === "br") {
        line += " ";
      } else if (name === "cxn" && (attr(attrs, "type") ?? "parOf") === "parOf") {
        const from = attr(attrs, "srcId");
        const childId = attr(attrs, "destId");
        if (from === undefined || childId === undefined) return;
        const links = childrenOf.get(from) ?? [];
        links.push({
          childId,
          order: Number(attr(attrs, "srcOrd") ?? 0) || 0,
          arrows: [attr(attrs, "parTransId"), attr(attrs, "sibTransId")].filter((id) => id !== undefined),
        });
        childrenOf.set(from, links);
        linked.add(childId);
      }
    },
    close: (name) => {
      if (name === "t") {
        inText = Math.max(0, inText - 1);
      } else if (name === "p") {
        if (point && line.trim() !== "") point.push(line.replace(/\s+/g, " ").trim());
        line = "";
      } else if (name === "pt") {
        point = null;
      }
    },
    // A point's text body and the runs in it are both `t`; only the runs hold text.
    text: (t) => {
      if (point && inText > 1) line += t;
    },
  }, budget);
  for (const links of childrenOf.values()) links.sort((a, b) => a.order - b.order);

  const lines: string[] = [];
  const written = new Set<string>();
  const write = (id: string, depth: number) => {
    if (written.has(id)) return;
    written.add(id);
    const indent = "  ".repeat(Math.max(0, Math.min(depth, MAX_LIST_INDENT)));
    for (const text of textOf.get(id) ?? []) lines.push(`${indent}- ${text}`);
  };
  const visited = new Set<string>();
  const walk = (root: string, rootDepth: number) => {
    const pending: Array<{ id: string; depth: number; arrows: string[] }> = [{ id: root, depth: rootDepth, arrows: [] }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { id, depth, arrows } = next;
      if (visited.has(id)) continue;
      visited.add(id);
      if (visited.size % 1024 === 0) budget.checkTime();
      write(id, depth);
      for (const arrow of arrows) write(arrow, depth);
      for (const link of [...childrenOf.get(id) ?? []].reverse()) pending.push({ id: link.childId, depth: depth + 1, arrows: link.arrows });
    }
  };
  for (const id of documents) walk(id, -1);
  for (const id of items) if (!linked.has(id)) walk(id, 0);
  for (const id of items) walk(id, 0);
  for (const id of textOf.keys()) write(id, 0);
  return lines;
}
