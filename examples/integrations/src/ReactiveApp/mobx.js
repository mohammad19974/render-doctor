import { action, observable } from 'mobx';
export { observer as observe } from 'mobx-react-lite';

export const library = 'MobX';
const focused = import.meta.env.MODE === 'mobx-after';
const order = observable({ quantity: 1, unread: 0 });

export function useQuantity() {
  // Copying the whole observable inside observer tracks every field, including unread.
  const selection = focused ? order : { ...order };
  return selection.quantity;
}

export const useUnread = () => order.unread;
export const notify = action(() => { order.unread++; });
export const add = action(() => { order.quantity++; });
