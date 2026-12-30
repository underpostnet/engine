'use strict';

// A person plays and authors on a running stack, in a visible browser on this host: the portal, Cyberia Studio and
// the game client, from the sign-in on. Opt-in: `node bin/cyberia run-workflow e2e` checks the stack, then sets
// CYBERIA_JOURNEY_URL, CYBERIA_JOURNEY_EMAIL and CYBERIA_JOURNEY_PASSWORD. The account is an admin of the stack.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openJourney } from '@underpostnet/pwa-builder/playwright';
import { RELEASE_CONTENT } from '../../../src/projects/cyberia/content/release-content.js';
import { signIn } from '../../support/app-shell.js';
import { enterGame, equipItem, travelToOtherWorld, walkToAnotherMap } from '../support/game-client.js';
import {
  accountName,
  authorWeapon,
  bagRow,
  giveItem,
  hotReload,
  openOfflineProfile,
  playWorld,
} from '../support/studio.js';

const PORTAL = process.env.CYBERIA_JOURNEY_URL ?? '';
const ACCOUNT = {
  email: process.env.CYBERIA_JOURNEY_EMAIL ?? '',
  password: process.env.CYBERIA_JOURNEY_PASSWORD ?? '',
};
const [WORLD_1, WORLD_2] = RELEASE_CONTENT.instances;
/** A colour no world and no control uses, so the player finds the new item by its colour. */
const MAGENTA = [255, 0, 255];
const MINUTES = 60 * 1000;

describe.skipIf(!PORTAL)('Cyberia human journey', () => {
  let journey;

  /** Types the address of the portal, which also leaves the game. */
  const openPortal = () => journey.page.goto(PORTAL);

  beforeAll(async () => {
    journey = await openJourney({ name: 'cyberia', url: PORTAL });
    await journey.step('Sign in', () => signIn(journey, ACCOUNT));
  }, 2 * MINUTES);

  afterAll(() => journey?.close());

  it(
    'walks to another map in World 1, travels to World 2 and walks to another map there',
    async () => {
      const { page, step } = journey;
      await step(`Play ${WORLD_1.instanceCode}`, () => playWorld(journey, WORLD_1.instanceCode));
      await step('Enter the game', () => enterGame(journey));
      await step(`Walk to another map of ${WORLD_1.instanceCode}`, () => walkToAnotherMap(journey));
      await step(`Travel to ${WORLD_2.instanceCode}`, () => travelToOtherWorld(journey));
      expect(new URL(page.url()).pathname).toBe(WORLD_2.path);
      await step(`Walk to another map of ${WORLD_2.instanceCode}`, () => walkToAnotherMap(journey));
    },
    8 * MINUTES,
  );

  it(
    'authors an Object Layer in Studio, reloads the world and equips the item in the game',
    async () => {
      const { page, step } = journey;
      await step('Open the portal', openPortal);
      const itemId = `journey-${Date.now().toString(36)}`;
      const username = await step('Read the account name', () => accountName(journey));
      await step(`Paint, save and bind ${itemId}`, () => authorWeapon(journey, { itemId, colour: MAGENTA }));
      await step(`Hot reload ${WORLD_1.instanceCode}`, () => hotReload(journey, WORLD_1.instanceCode));
      await step(`Give ${itemId} to the player`, async () => {
        await openOfflineProfile(journey, username);
        await giveItem(journey, itemId);
      });
      await step(`Play ${WORLD_1.instanceCode}`, () => playWorld(journey, WORLD_1.instanceCode));
      await step('Enter the game', () => enterGame(journey));
      await step(`Equip ${itemId}`, () => equipItem(journey, MAGENTA));
      await step('Leave the game', openPortal);
      await step('See the item worn in the saved profile', async () => {
        await openOfflineProfile(journey, username);
        await bagRow(page, itemId).getByText('Worn', { exact: true }).waitFor();
      });
    },
    12 * MINUTES,
  );
});
