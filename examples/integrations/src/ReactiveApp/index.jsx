import { library, observe } from 'fixture-store';
import InboxView from './components/Inbox';
import QuoteListView from './components/QuoteList';

// Only MobX needs an observer boundary; the other adapters subscribe inside the views.
const Inbox = observe(InboxView);
const QuoteList = observe(QuoteListView);

export default function ReactiveApp() {
  return (
    <>
      <h1>{library}</h1>
      <Inbox />
      <QuoteList />
    </>
  );
}
