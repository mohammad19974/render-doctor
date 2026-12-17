// Notifications change the same store slice as quantity but never affect a quote.
export default async function ({ page, step, check }) {
  const verifyQuotes = async (quantity) => {
    await check.text('#quantity', String(quantity));
    await check.count('tbody tr', 24);
    const expected = Array.from({ length: 24 }, (_, i) => `$${(10 + i) * quantity}`);
    check.equal(await page.locator('tbody .total').allTextContents(), expected, 'every supplier total');
    check.equal(await page.locator('tbody td:last-child').allTextContents(),
      Array(24).fill(quantity === 1 ? 'Standard' : 'Free'), 'every shipping rate');
  };
  await check.text('#unread', '0');
  await verifyQuotes(1);
  await step('notifications');
  for (const unread of [1, 2]) {
    await page.click('#notify');
    await check.text('#unread', String(unread));
    await verifyQuotes(1);
  }
  await step('quantity');
  await page.click('#add');
  await verifyQuotes(2);
  await check.text('#unread', '2');
}
