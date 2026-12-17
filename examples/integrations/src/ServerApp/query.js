import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { broad, inbox, order, request, save } from './api';

export { QueryClientProvider as Provider } from '@tanstack/react-query';
export const label = 'TanStack Query';
const orderKey = ['account', order], inboxKey = ['account', inbox];

export function createCache() {
  return { client: new QueryClient({ defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
    mutations: { retry: false },
  } }) };
}

export function useInbox() {
  const client = useQueryClient();
  const { data, error, isFetching } = useQuery({ queryKey: inboxKey, queryFn: ({ signal }) => request(inbox, { signal }) });
  const notify = () => client.invalidateQueries({ queryKey: broad ? ['account'] : inboxKey });
  return { data, error, fetching: isFetching, notify };
}

export function useOrder() {
  const { data, error, isFetching, refetch } = useQuery({ queryKey: orderKey, queryFn: ({ signal }) => request(order, { signal }) });
  return { data, error, fetching: isFetching, refresh: refetch };
}

export function useSave() {
  const client = useQueryClient();
  const { mutate, reset, isPending, error, data } = useMutation({
    mutationFn: save,
    async onMutate(quantity) {
      await client.cancelQueries({ queryKey: orderKey });
      const previous = client.getQueryData(orderKey);
      client.setQueryData(orderKey, { ...previous, quantity });
      return previous;
    },
    onSuccess: (result) => client.setQueryData(orderKey, result),
    onError: (error, quantity, previous) => client.setQueryData(orderKey, previous),
  });
  return { submit: mutate, reset, pending: isPending, error, data };
}
