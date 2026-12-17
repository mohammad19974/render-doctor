import { library, wrap } from 'fixture-store';
import Inbox from './components/Inbox';
import QuoteList from './components/QuoteList';

export default function StoreApp() {
  return wrap(
    <>
      <h1>{library}</h1>
      <Inbox />
      <QuoteList />
    </>
  );
}
