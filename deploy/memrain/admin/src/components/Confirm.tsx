import { useCallback, useState, type ReactNode } from "react";
import { Dialog } from "./Dialog.tsx";

export interface Ask {
  /** A question that names the thing: "Revoke the key laptop?" */
  title: string;
  /** What happens, and whether it can be undone. */
  body: ReactNode;
  /** The button that goes ahead, named after the action. */
  action: string;
  /** Red for a change that takes something away. */
  danger?: boolean;
}

/**
 * "Are you sure?" in the page's own dialog. `ask` resolves true only on the
 * action button; Cancel takes the opening focus, and Escape or a tap outside
 * is a no. Render the returned node anywhere in the component.
 */
export function useConfirm(): [ReactNode, (a: Ask) => Promise<boolean>] {
  const [open, setOpen] = useState<{ ask: Ask; answer: (yes: boolean) => void } | null>(null);
  const ask = useCallback((a: Ask) => new Promise<boolean>((answer) => setOpen({ ask: a, answer })), []);
  const done = (yes: boolean) => { open?.answer(yes); setOpen(null); };
  return [open && (
    <Dialog title={open.ask.title} onClose={() => done(false)}>
      <div className="dialog-text">{open.ask.body}</div>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={() => done(false)}>Cancel</button>
        <button type="button" className={`btn ${open.ask.danger ? "btn-danger" : "btn-primary"}`} onClick={() => done(true)}>{open.ask.action}</button>
      </div>
    </Dialog>
  ), ask];
}
