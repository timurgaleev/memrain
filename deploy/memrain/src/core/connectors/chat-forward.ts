/**
 * Forwarded chat messages on a day page, written under the sender's own text
 * the way a mail client writes a forward: the separator line is the one
 * loops/detect.ts reads, so nothing below it counts as the sender's words.
 */
export interface ChatForward {
  /** Who wrote the original, as the provider names them. */
  from: string | null;
  /** When the original was written, epoch ms; NaN when the provider does not say. */
  writtenAt: number;
  text: string;
}

export function withForwards(own: string, forwards: readonly ChatForward[]): string {
  const blocks = forwards.map((f) => {
    const at = new Date(f.writtenAt);
    return [
      "---------- Forwarded message ---------",
      ...(f.from === null ? [] : [`From: ${f.from.replace(/\s+/g, " ")}`]),
      ...(Number.isNaN(at.getTime()) ? [] : [`Date: ${at.toISOString().slice(0, 16).replace("T", " ")}`]),
      f.text,
    ].join("\n");
  });
  return [own, ...blocks].filter((s) => s !== "").join("\n\n");
}
