import { atom, getDefaultStore, useAtomValue } from 'jotai';

export const library = 'Jotai';
export const observe = (View) => View;
const focused = import.meta.env.MODE === 'jotai-after';
const order = atom({ quantity: 1, unread: 0 });
const unread = atom((get) => get(order).unread);
const quantity = atom((get) => get(order).quantity);

export function useQuantity() {
  const selection = useAtomValue(focused ? quantity : order);
  return focused ? selection : selection.quantity;
}

export const useUnread = () => useAtomValue(unread);

function increment(key) {
  getDefaultStore().set(order, (prev) => ({ ...prev, [key]: prev[key] + 1 }));
}

export const notify = () => increment('unread');
export const add = () => increment('quantity');
