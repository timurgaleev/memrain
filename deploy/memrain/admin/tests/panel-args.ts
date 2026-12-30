// What the server keeps of a panel's tool call (http/admin-tool.ts). The mock servers ask it for every call, so an
// argument the server would silently drop fails the UI check that sent it.
import { sanitizeAdminToolArgs } from "../../src/http/admin-tool.ts";

/** The refusal to answer with; null when every argument reaches the tool as it was sent. */
export function droppedArgs(name: string, args: Record<string, unknown> = {}): Response | null {
  const kept = sanitizeAdminToolArgs(name, args);
  const lost = kept.ok ? Object.keys(args).filter((k) => args[k] !== undefined && !(k in kept.args)) : ["(refused)"];
  if (lost.length === 0) return null;
  const message = `the server drops ${name}: ${lost.join(", ")}`;
  console.error(message);
  return Response.json({ ok: false, error: "invalid_arguments", message }, { status: 400 });
}
