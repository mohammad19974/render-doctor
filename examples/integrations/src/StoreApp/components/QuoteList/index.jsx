import { add, useSelection } from 'fixture-store';
import Quotes from '../../../Quotes';

// The before and compiler variants deliberately subscribe to the whole order.
const narrow = import.meta.env.MODE === 'narrow';
const projected = import.meta.env.MODE.startsWith('projection-');
// Cache per snapshot: a fresh object on *every read* violates useSyncExternalStore.
// A new order still produces a new projection even when its quantity stayed the same.
const projections = new WeakMap();
function selectPricing({ order }) {
  if (narrow) return order.quantity;
  if (!projected) return order;
  if (!projections.has(order)) projections.set(order, { quantity: order.quantity });
  return projections.get(order);
}

export default function QuoteList() {
  const selection = useSelection(selectPricing);
  const quantity = narrow ? selection : selection.quantity;
  return (
    <section>
      <button id="add" onClick={add}>Add one</button>
      Quantity:{' '}<output id="quantity">{quantity}</output>
      <Quotes quantity={quantity} />
    </section>
  );
}
