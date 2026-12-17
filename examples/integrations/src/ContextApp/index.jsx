import Quotes from '../Quotes';
import PriceConsumer from './components/PriceConsumer';
import PriceProvider from './components/PriceProvider';

const wide = import.meta.env.MODE.startsWith('context-wide-');

export default function ContextApp() {
  return (
    <>
      <h1>{wide ? 'Context · broad value' : 'Context · unstable value'}</h1>
      <PriceProvider>
        <Quotes row={PriceConsumer} />
      </PriceProvider>
    </>
  );
}
