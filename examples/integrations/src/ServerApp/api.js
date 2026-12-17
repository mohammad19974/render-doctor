export const order = '/api/order';
export const inbox = '/api/unread';
export const broad = import.meta.env.MODE.endsWith('-before');

export async function request(path, options) {
  const response = await fetch(path, options);
  if (response.ok) return response.json();
  const message = `HTTP ${response.status}`;
  let body;
  try { body = await response.json(); }
  catch (cause) { throw new Error(message, { cause }); }
  throw new Error(body?.error ?? message);
}

export function save(quantity) {
  return request(order, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quantity }),
  });
}
