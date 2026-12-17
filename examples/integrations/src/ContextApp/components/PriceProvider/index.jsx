import { useMemo, useState } from 'react';
import { CartContext, QuantityContext } from '../../contexts';

const unstable = import.meta.env.MODE === 'context-unstable-before';

export default function PriceProvider({ children }) {
  const [unread, setUnread] = useState(0);
  const [quantity, setQuantity] = useState(1);
  const cart = useMemo(() => ({ quantity, unread }), [quantity, unread]);
  const stable = useMemo(() => ({ quantity }), [quantity]);
  return (
    <CartContext.Provider value={cart}>
      <button id="notify" onClick={() => setUnread((n) => n + 1)}>Notify</button>
      <span id="unread">{unread}</span>
      <button id="add" onClick={() => setQuantity((n) => n + 1)}>Add</button>
      <span id="quantity">{quantity}</span>
      <QuantityContext.Provider value={unstable ? { quantity } : stable}>
        {children}
      </QuantityContext.Provider>
    </CartContext.Provider>
  );
}
