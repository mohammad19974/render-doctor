import QuoteRow from './components/QuoteRow';

const offers = Array.from({ length: 24 }, (_, index) => ({ id: `Offer ${index + 1}`, price: 10 + index }));

export default function Quotes({ quantity, row: Row = QuoteRow }) {
  return (
    <table>
      <caption>Supplier quotes</caption>
      <thead><tr><th>Unit price</th><th>Total</th><th>Shipping</th></tr></thead>
      <tbody>
        {offers.map(({ id, price }) => <Row key={id} price={price} quantity={quantity} />)}
      </tbody>
    </table>
  );
}
