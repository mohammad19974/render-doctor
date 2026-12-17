import useSWR, { useSWRConfig } from 'swr';
import useSWRMutation from 'swr/mutation';
import { broad, inbox, order, request, save } from './api';

export { SWRConfig as Provider } from 'swr';
export const label = 'SWR';

export function createCache() {
  return { value: {
    provider: () => new Map(), shouldRetryOnError: false, revalidateOnFocus: false, revalidateOnReconnect: false,
  } };
}

export function useInbox() {
  const { mutate } = useSWRConfig();
  const { data, error, isValidating } = useSWR(inbox, request);
  const notify = () => mutate(broad ? (key) => key === inbox || key === order : inbox);
  return { data, error, fetching: isValidating, notify };
}

export function useOrder() {
  const { data, error, isValidating, mutate } = useSWR(order, request);
  return { data, error, fetching: isValidating, refresh: mutate };
}

export function useSave() {
  const { trigger, reset, isMutating, error, data } = useSWRMutation(order, (_, { arg }) => save(arg), {
    populateCache: true, rollbackOnError: true, revalidate: false, throwOnError: false,
  });
  const submit = (quantity) => trigger(quantity, { optimisticData: (previous) => ({ ...previous, quantity }) });
  return { submit, reset, pending: isMutating, error, data };
}
