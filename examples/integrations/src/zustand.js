import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

export const library = 'Zustand';
export const wrap = (children) => children;
const useOrder = create(() => ({ order: { quantity: 1, unread: 0 } }));

function useShallowOrder(selector) {
  return useOrder(useShallow(selector));
}
export const useSelection = import.meta.env.MODE === 'projection-after' ? useShallowOrder : useOrder;

function increment(key) {
  useOrder.setState(({ order }) => ({ order: { ...order, [key]: order[key] + 1 } }));
}

export const notify = () => increment('unread');
export const add = () => increment('quantity');
