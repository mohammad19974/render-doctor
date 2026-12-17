import { useContext, useState } from 'react';
import { RefreshDispatch } from '../../refresh';

export default function Inbox() {
  const [unread, setUnread] = useState(0);
  const dispatch = useContext(RefreshDispatch);
  function notify() {
    setUnread((n) => n + 1);
    dispatch?.('refresh');
  }
  return (
    <>
      <button id="notify" onClick={notify}>Notify</button>
      <span id="unread">{unread}</span>
    </>
  );
}
