import { add, useQuantity } from 'fixture-store';
import Quotes from '../../../Quotes';

export default function QuoteList() {
  const quantity = useQuantity();
  return (
    <section>
      <button id="add" onClick={add}>Add one</button>
      Quantity:{' '}<output id="quantity">{quantity}</output>
      <Quotes quantity={quantity} />
    </section>
  );
}
