/** A step's circle, ticked once it is done. */
export function CheckIcon({ done }: { done: boolean }) {
  return (
    <svg className={`step-icon${done ? " step-icon-done" : ""}`} viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <circle cx="10" cy="10" r="8.5" />
      {done && <path d="M6 10.4 8.7 13 14 7.5" />}
    </svg>
  );
}
