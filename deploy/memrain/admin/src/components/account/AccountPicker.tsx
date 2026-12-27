import type { AccountCalls, PickedAccount } from "./calls.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import { ListPicker } from "./ListPicker.tsx";
import { MailFolderPicker } from "./MailFolderPicker.tsx";
import type { PickerKind } from "./pickers.ts";

/** What of an account is read, opened under it. */
export function AccountPicker({ kind, ...p }: {
  kind: PickerKind;
  account: PickedAccount;
  calls: AccountCalls;
  id: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  if (kind === "mail-folders") return <MailFolderPicker {...p} />;
  if (kind === "drive-folders" || kind === "ms-folders") return <FolderPicker kind={kind} {...p} />;
  return <ListPicker kind={kind} {...p} />;
}
