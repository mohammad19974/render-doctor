import { createElement } from 'react';
import { configureStore, createSlice } from '@reduxjs/toolkit';
import { Provider, shallowEqual, useSelector } from 'react-redux';

const order = createSlice({
  name: 'order',
  initialState: { quantity: 1, unread: 0 },
  reducers: {
    notify(state) { state.unread++; },
    add(state) { state.quantity++; },
  },
});
const store = configureStore({ reducer: { order: order.reducer } });

export const library = 'Redux';
export const wrap = (children) => createElement(Provider, { store }, children);
function useShallowOrder(selector) {
  return useSelector(selector, shallowEqual);
}
export const useSelection = import.meta.env.MODE === 'projection-after' ? useShallowOrder : useSelector;
export const notify = () => store.dispatch(order.actions.notify());
export const add = () => store.dispatch(order.actions.add());
