import Shipping from './components/Shipping';
import Total from './components/Total';

export default function QuoteRow({ price, quantity }) {
  return (
    <tr>
      <th scope="row">${price}</th>
      <Total amount={price * quantity} />
      <Shipping quantity={quantity} />
    </tr>
  );
}
