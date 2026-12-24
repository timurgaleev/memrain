import { InfoTip } from "./InfoTip.tsx";

/** Why something waits for the brain's web address, and who can set it. */
export function PublicAddressTip() {
  return (
    <InfoTip label="Public address">
      Apps, passkeys and sign-in pages need the brain's https address. Whoever runs the server sets it there
      as <code>MEMRAIN_PUBLIC_URL</code> and restarts Memrain.
    </InfoTip>
  );
}
