import { computed, signal } from '@preact/signals-react';
import { useSignals } from '@preact/signals-react/runtime';

export const library = 'Signals';
export const observe = (View) => View;
const focused = import.meta.env.MODE === 'signals-after';
const quantity = signal(1);
const unread = signal(0);
const order = computed(() => ({ quantity: quantity.value, unread: unread.value }));

export function useQuantity() {
  useSignals();
  return focused ? quantity.value : order.value.quantity;
}

// Passing the signal itself to JSX keeps the text subscription out of Inbox.
export const useUnread = () => unread;
export const notify = () => { unread.value++; };
export const add = () => { quantity.value++; };
