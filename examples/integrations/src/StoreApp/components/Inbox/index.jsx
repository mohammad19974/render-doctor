import { notify, useSelection } from 'fixture-store';

const selectUnread = (state) => state.order.unread;

export default function Inbox() {
  const unread = useSelection(selectUnread);
  return (
    <section>
      <button id="notify" onClick={notify}>Receive notification</button>
      Unread:{' '}<output id="unread">{unread}</output>
    </section>
  );
}
