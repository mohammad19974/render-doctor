import { useSave } from 'fixture-store';

export default function Controls({ children, quantity, loading, refresh }) {
  const { submit, reset, pending, error, data } = useSave();
  const status = pending ? 'Saving' : error?.message ?? (data ? 'Saved' : 'Idle');
  return (
    <fieldset disabled={pending || loading}>
      {children}
      <button id="add" disabled={quantity == null} onClick={() => submit(quantity + 1)}>Add one</button>
      <button id="refresh" onClick={() => refresh()}>Refresh order</button>
      <output id="save-status">{status}</output>
      {error && <button id="reset" onClick={reset}>Dismiss error</button>}
    </fieldset>
  );
}
