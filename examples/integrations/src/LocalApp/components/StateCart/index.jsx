import { useState } from 'react';
import Pricing from '../Pricing';

export default function StateCart() {
  const [unread, setUnread] = useState(0);
  return (
    <Pricing>
      <button id="notify" onClick={() => setUnread((n) => n + 1)}>Notify</button>
      <span id="unread">{unread}</span>
    </Pricing>
  );
}
