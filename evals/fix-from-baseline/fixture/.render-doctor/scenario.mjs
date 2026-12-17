// Scenario: type into the search box, then toggle the theme.
export const path = '/';
export default async function ({ page, step }) {
  await page.waitForSelector('#q');
  await step('type-query');
  await page.click('#q');
  await page.keyboard.type('hello world', { delay: 30 });
  await step('toggle-theme');
  await page.click('#toggle');
  await page.waitForTimeout(200);
}
