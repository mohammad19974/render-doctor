import { useOrder } from 'fixture-store';
import Quotes from '../../../Quotes';
import Controls from './components/Controls';

export default function Order({ children }) {
  const { data, error, fetching, refresh } = useOrder();
  // A background refresh must keep the confirmed prices usable in both variants.
  const loading = fetching && !data;
  return (
    <>
      <Controls quantity={data?.quantity} loading={loading} refresh={refresh}>{children}</Controls>
      <output id="order-status">{error?.message ?? (loading ? 'Loading' : 'Ready')}</output>
      {data && (
        <>
          Quantity: <output id="quantity">{data.quantity}</output>
          Version: <output id="version">{data.version}</output>
          <Quotes quantity={data.quantity} />
        </>
      )}
    </>
  );
}
