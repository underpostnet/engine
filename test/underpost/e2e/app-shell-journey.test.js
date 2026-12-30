'use strict';

// A visitor walks the menu of any running Underpost client in a visible browser on this host. Opt-in: set
// UNDERPOST_JOURNEY_URL, such as http://localhost:4001 for `npm run dev`.

import { openJourney } from '@underpostnet/pwa-builder/playwright';
import { openView } from '../../support/app-shell.js';

const APPLICATION = process.env.UNDERPOST_JOURNEY_URL ?? '';

describe.skipIf(!APPLICATION)('app shell human journey', () => {
  let journey;

  beforeAll(async () => {
    journey = await openJourney({ name: 'app-shell', url: APPLICATION });
  }, 60000);

  afterAll(() => journey?.close());

  it('opens each public view from the menu and returns home', async () => {
    const { page, person, step } = journey;
    for (const [view, control] of [
      ['log-in', '.btn-log-in'],
      ['sign-up', '.btn-sign-up'],
      ['settings', '.modal-settings'],
    ])
      await step(`Open ${view}`, async () => {
        await openView(journey, view);
        await page.waitForURL((url) => url.pathname.replace(/\/$/, '').endsWith(`/${view}`));
        await page.locator(control).filter({ visible: true }).first().waitFor();
      });
    await step('Go home', async () => {
      await person.click('.action-btn-home');
      await page.waitForURL(APPLICATION);
    });
  }, 120000);
});
