import { useReducer } from 'react';
import Quotes from '../../../Quotes';
import { RefreshDispatch } from '../../refresh';

const mode = import.meta.env.MODE;
const refreshOnNotify = mode.startsWith('reducer-');

function pricing(state, action) {
  if (action === 'add') return { quantity: state.quantity + 1 };
  if (action === 'refresh' && mode === 'reducer-before') return { ...state };
  return state;
}

export default function Pricing({ children }) {
  const [{ quantity }, dispatch] = useReducer(pricing, { quantity: 1 });
  return (
    <>
      <RefreshDispatch.Provider value={refreshOnNotify ? dispatch : null}>{children}</RefreshDispatch.Provider>
      <button id="add" onClick={() => dispatch('add')}>Add</button>
      <span id="quantity">{quantity}</span>
      <Quotes quantity={quantity} />
    </>
  );
}
