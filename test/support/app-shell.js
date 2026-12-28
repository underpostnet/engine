'use strict';

/**
 * @module test/support/app-shell
 * @description What a person does in the shell every Underpost client shares: the menu and the sign-in.
 */

/**
 * Opens the menu and follows its entries: a submenu first, then its entry. An open submenu stays open.
 * @param {object} journey - A journey of `@underpostnet/pwa-builder/playwright`.
 * @param {...string} entries - Menu entry ids.
 */
const openView = async ({ page, person }, ...entries) => {
  await person.click('.shell-nav-toggle');
  for (const entry of entries) {
    const open = await page
      .locator(`.menu-btn-container-children-${entry}`)
      .evaluateAll((children) => children.some(({ offsetHeight }) => offsetHeight > 0));
    if (!open) await person.click(`.main-btn-${entry}`);
  }
};

/**
 * Signs in with the form of the menu.
 * @param {object} journey - A journey of `@underpostnet/pwa-builder/playwright`.
 * @param {{email: string, password: string}} account
 */
const signIn = async (journey, { email, password }) => {
  const { page, person } = journey;
  await openView(journey, 'log-in');
  await person.type('.log-in-email', email);
  await person.type('.log-in-password', password);
  await person.click('.btn-log-in');
  await page.locator('.main-btn-log-out').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.querySelector('.main-btn-log-out').style.display !== 'none');
};

export { openView, signIn };
