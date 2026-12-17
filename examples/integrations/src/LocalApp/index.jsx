import Inbox from './components/Inbox';
import Pricing from './components/Pricing';
import StateCart from './components/StateCart';

const mode = import.meta.env.MODE;

export default function LocalApp() {
  return (
    <>
      <h1>{mode.startsWith('reducer-') ? 'useReducer' : 'useState'}</h1>
      {mode === 'state-before' ? <StateCart /> : <Pricing><Inbox /></Pricing>}
    </>
  );
}
