const order = 'GET /api/order', inbox = 'GET /api/unread';
const post = (quantity) => `POST /api/order ${JSON.stringify({ quantity })}`;
const key = (req) => `${req.method()} ${new URL(req.url()).pathname} ${req.postData() ?? ''}`.trim();

export default async function ({ page, step, check }) {
  // Each run owns its responses, including the order version only the server can confirm.
  const calls = [], expected = [];
  let responses = Promise.resolve({});
  await page.route('**/api/**', async (route) => {
    const request = key(route.request());
    calls.push(request);
    const replies = await responses;
    const json = replies[request] ?? { error: 'Unexpected request' };
    await route.fulfill({ status: json.error ? 409 : 200, json });
  });

  const verifyCalls = () => check.equal(calls.toSorted(), expected.toSorted(), 'API requests including POST bodies');
  async function click(name, button, replies, pending) {
    verifyCalls();
    await step(name);
    const requests = Object.keys(replies);
    expected.push(...requests);
    let release;
    responses = new Promise((resolve) => { release = resolve; });
    try {
      await Promise.all([
        ...requests.map((k) => page.waitForRequest((req) => key(req) === k, { timeout: 5000 })),
        page.click(button),
      ]);
      await pending();
    } finally {
      release(replies);
    }
  }
  async function quotes(quantity, version) {
    await check.text('#quantity', String(quantity));
    await check.text('#version', String(version));
    await check.count('tbody tr', 24);
    check.equal(await page.locator('tbody .total').allTextContents(),
      Array.from({ length: 24 }, (_, i) => `$${(10 + i) * quantity}`), 'all supplier totals');
    check.equal(await page.locator('tbody td:last-child').allTextContents(),
      Array(24).fill(quantity === 1 ? 'Standard' : 'Free'), 'all shipping rates');
  }
  async function ready(status, unread) {
    await check.text('#order-status', 'Ready');
    await check.text('#save-status', status);
    await check.text('#unread', String(unread));
    await check.visible('#notify:enabled');
    await check.visible('#add:enabled');
    await check.visible('#refresh:enabled');
  }

  await check.visible('#open');
  const mode = await page.locator('h1').getAttribute('data-mode');
  check(/^(query|swr)-(before|after)$/.test(mode), 'server fixture mode');
  const broad = mode.endsWith('-before');
  const initial = { quantity: 1, version: 1 };
  await click('open', '#open', { [order]: initial, [inbox]: 0 }, async () => {
    await check.text('#order-status', 'Loading');
    await check.text('#unread', 'Loading');
    await check.visible('#add:disabled');
    await check.visible('#notify:disabled');
    await check.count('tbody tr', 0);
  });
  await ready('Idle', 0);
  await quotes(1, 1);

  await click('notifications', '#notify', broad ? { [inbox]: 1, [order]: initial } : { [inbox]: 1 }, async () => {
    await check.visible('#notify:disabled');
    await check.text('#unread', '0');
    await check.text('#order-status', 'Ready');
    await check.visible('#add:enabled');
    await quotes(1, 1);
  });
  await ready('Idle', 1);
  await quotes(1, 1);

  for (const [name, quantity, reply, status] of [
    ['success', 2, { quantity: 2, version: 2 }, 'Saved'],
    ['rollback', 3, { error: 'Out of stock' }, 'Out of stock'],
  ]) {
    await click(name, '#add', { [post(quantity)]: reply }, async () => {
      await check.text('#save-status', 'Saving');
      await check.visible('#add:disabled');
      await check.visible('#notify:disabled');
      await check.visible('#refresh:disabled');
      await quotes(quantity, quantity - 1);
    });
    await ready(status, 1);
    await quotes(2, 2);
  }
  await step('reset');
  await page.click('#reset');
  await check.hidden('#reset');
  await ready('Idle', 1);
  await quotes(2, 2);
  // A truly changed order must still be fetched. Keep showing the last confirmed
  // prices while waiting, then replace them with the server's new revision.
  await click('refresh', '#refresh', { [order]: { quantity: 4, version: 3 } }, async () => {
    await quotes(2, 2);
  });
  await quotes(4, 3);
  await ready('Idle', 1);
  verifyCalls();
}
