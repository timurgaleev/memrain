import { Fragment, useEffect, type ReactNode } from "react";
import { useAsync } from "../../hooks.ts";
import type { AccountCalls, PickedAccount } from "./calls.ts";

export interface PickerProps {
  account: PickedAccount;
  calls: AccountCalls;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}

/** A picker under its account: the skeleton while its list loads, why it did not load, then the form. A new answer starts the form over. */
export function PickerFrame<T>({ id, calls, load, reloadOn, loading, onClose, children }: {
  id: string;
  calls: AccountCalls;
  load: () => Promise<T>;
  /** What the list belongs to: another one loads anew. */
  reloadOn: string;
  loading: string;
  onClose: () => void;
  children: (data: T, reload: () => void) => ReactNode;
}) {
  const state = useAsync(load, [reloadOn]);
  // Closing the picker from inside it hands the focus back to the button that opened it.
  useEffect(() => {
    const opener = document.activeElement;
    return () => {
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="calendar-picker" id={id}>
      {state.data !== null ? <Fragment key={state.updatedAt}>{children(state.data, state.reload)}</Fragment>
        : state.status === "error" ? <LoadFailed error={calls.errorText(state.error)} onRetry={state.reload} onClose={onClose} />
          : <Skeleton label={loading} />}
    </div>
  );
}

export const Skeleton = ({ label }: { label: string }) => (
  <div className="skeleton" aria-busy="true" aria-label={label}><span /><span /></div>
);

export function LoadFailed({ error, onRetry, onClose }: { error: string; onRetry: () => void; onClose?: () => void }) {
  return (
    <>
      <p className="error-text" role="alert">{error}</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>Retry</button>
        {onClose && <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button>}
      </div>
    </>
  );
}

/** A picker's form: Enter in its search field searches, and does not save. */
export function PickerForm({ onSave, children }: { onSave: () => void; children: ReactNode }) {
  return (
    <form
      className="calendar-form"
      onSubmit={(e) => { e.preventDefault(); onSave(); }}
      onKeyDown={(e) => { if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "search") e.preventDefault(); }}
    >
      {children}
    </form>
  );
}
