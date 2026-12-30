/** An AI model's id as its name: `eu.anthropic.claude-haiku-5-5-20260101-v1:0` → `Claude Haiku 5.5`. */
export function modelName(id: string): string {
  const base = id.replace(/^.*\//, "").replace(/:\d+$/, "").split(".").filter((p) => /[a-z]/i.test(p)).pop() ?? id;
  return base
    .replace(/-v1$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2")
    .split(/[-\s]+/)
    .filter(Boolean)
    .map((w) => (/^v\d/.test(w) ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ");
}
