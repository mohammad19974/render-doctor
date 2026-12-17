import { notify, useUnread } from 'fixture-store';

export default function Inbox() {
  const unread = useUnread();
  return (
    <section>
      <button id="notify" onClick={notify}>Receive notification</button>
      Unread:{' '}<output id="unread">{unread}</output>
    </section>
  );
}
