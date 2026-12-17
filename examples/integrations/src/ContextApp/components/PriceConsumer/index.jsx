import { useContext } from 'react';
import QuoteRow from '../../../Quotes/components/QuoteRow';
import { CartContext, QuantityContext } from '../../contexts';

const PriceContext = import.meta.env.MODE === 'context-wide-before' ? CartContext : QuantityContext;

export default function PriceConsumer({ price }) {
  const { quantity } = useContext(PriceContext);
  return <QuoteRow price={price} quantity={quantity} />;
}
