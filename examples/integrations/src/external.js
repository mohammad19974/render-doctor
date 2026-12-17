import { useSyncExternalStore } from 'react';

// No library involved: subscribers get the same snapshot until a write.
let snapshot = { order: { quantity: 1, unread: 0 } };
const listeners = new Set();
function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function increment(key) {
  const { order } = snapshot;
  snapshot = { order: { ...order, [key]: order[key] + 1 } };
  for (const listener of listeners) listener();
}

export const library = 'useSyncExternalStore';
export const wrap = (children) => children;
export function useSelection(select) {
  return useSyncExternalStore(subscribe, () => select(snapshot));
}
export const notify = () => increment('unread');
export const add = () => increment('quantity');
