import { useInbox } from 'fixture-store';

export default function Inbox() {
  const { data, error, fetching, notify } = useInbox();
  return (
    <section>
      <button id="notify" disabled={fetching} onClick={notify}>Receive notification</button>
      Unread: <output id="unread">{error?.message ?? data ?? 'Loading'}</output>
    </section>
  );
}
