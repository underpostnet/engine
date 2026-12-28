'use strict';

/**
 * @module test/cyberia/support/studio
 * @description What an author does in Cyberia Studio and in the portal: each step goes through the menu and the
 * controls of the page.
 */

import { openView } from '../../support/app-shell.js';

const STUDIO = 'cyberia-studio';

/** The `#RRGGBBAA` text of an opaque colour. */
const hexOf = (colour) => `#${[...colour, 255].map((value) => value.toString(16).padStart(2, '0')).join('')}`;

/** Clicks a target until `sight` shows: a list that is drawn again during a press loses the click. */
const clickFor = async (person, target, sight, tries = 5) => {
  await person.click(target);
  await sight.waitFor({ timeout: 3000 }).catch((error) => {
    if (tries === 1) throw error;
    return clickFor(person, target, sight, tries - 1);
  });
};

/** Selects a tab of an editor. */
const openTab = (person, tabs, tab) => person.click(`.${tabs} [role="tab"][data-tab="${tab}"]`);

/** Enters a world from the world selection. */
const playWorld = async (journey, instanceCode) => {
  const { page, person } = journey;
  await openView(journey, 'instance-selection');
  await person.click(page.locator('.isv-card', { hasText: instanceCode }).locator('.isv-play'));
};

/** Reads the name of the signed-in account. */
const accountName = async (journey) => {
  const { page, person } = journey;
  await openView(journey, 'account');
  const field = page.locator('.account-username');
  await field.waitFor();
  return await field.inputValue();
};

/**
 * Paints a weapon of one colour, saves it, and binds it as the version the runtime runs.
 * @param {object} journey
 * @param {{itemId: string, colour: number[]}} item
 */
const authorWeapon = async (journey, { itemId, colour }) => {
  const { page, person } = journey;
  await openView(journey, STUDIO, 'object-layer-engine');
  await person.type('object-layer-engine input[part="hex-input"]', hexOf(colour));
  await person.press('Enter');
  await person.click('object-layer-engine [part="tool-fill"]');
  await person.click('object-layer-engine canvas[part="canvas"]');
  await openTab(person, 'ol-tabs', 'frames');
  await person.click('.direction-code-bar-frames-btn-08');
  await page.locator('.frames-08 img').waitFor();
  await openTab(person, 'ol-tabs', 'item');
  await person.type('.ol-input-item-id', itemId);
  await person.type('.ol-input-item-description', 'A weapon of the human journey');
  await person.click('.dropdown-label-ol-dropdown-item-type');
  await person.click('.dropdown-option-ol-dropdown-item-type-weapon');
  await person.click('.toggle-form-container-ol-toggle-item-activable');
  await person.click('.ol-btn-randomize-stats');
  await person.click('.ol-crud [data-crud="save"]');
  await person.click('[class*="btn-edit-object-layer-"]');
  await person.click('.ol-btn-bind');
  await person.click('.btn-confirm-ol-bind-confirm');
  await page.locator('.ol-binding-banner', { hasText: 'is the one the runtime runs' }).waitFor();
};

/** Rebuilds the world of an instance on its game servers. */
const hotReload = async (journey, instanceCode) => {
  const { page, person } = journey;
  await openView(journey, STUDIO, 'cyberia-instance-engine');
  await openTab(person, 'instance-engine-tabs', 'library');
  await person.click(
    page.locator('.ag-row', { hasText: instanceCode }).locator('[class*="management-table-btn-load-instance-"]'),
  );
  await openTab(person, 'instance-engine-tabs', 'runtime');
  await person.click('.btn-instance-engine-toggle-hot-reload');
  await person.click('.btn-instance-engine-hot-reload');
  const status = page.locator('.instance-engine-hot-reload-status', { hasText: 'via' });
  await status.waitFor({ timeout: 60000 });
  return await status.innerText();
};

/** Opens the profile of an account and waits until no game server holds it. */
const openOfflineProfile = async (journey, username) => {
  const { page, person } = journey;
  await openView(journey, STUDIO, 'cyberia-player-manager');
  await person.type('.player-manager-search', username);
  const row = page.locator('.player-manager-row', { hasText: username });
  await clickFor(person, row, page.locator('.player-manager-stacks h5').first());
  const form = page.locator('.player-manager-add');
  for (const deadline = Date.now() + 120000; !(await form.isVisible()); await person.pause(1000)) {
    if (Date.now() > deadline) throw new Error(`a game server still holds the profile of ${username}`);
    await person.click('.player-manager-refresh');
  }
};

/** The row of an item in the bag of the open profile. */
const bagRow = (page, itemId) => page.locator(`.player-manager-stack[data-container="bag"][data-item="${itemId}"]`);

/** Puts one item in the bag of the open profile, in the place of the items of earlier journeys: a bag is small. */
const giveItem = async ({ page, person }, itemId) => {
  await person.type('.player-manager-stack-reason', 'Human journey');
  const earlier = page.locator('.player-manager-stack[data-container="bag"][data-item^="journey-"]');
  for (const { item } of await earlier.evaluateAll((rows) => rows.map(({ dataset }) => ({ ...dataset })))) {
    await person.click(bagRow(page, item).locator('[data-op="remove"]'));
    await person.click('.btn-confirm-editor-crud-remove-stack-confirm');
    await bagRow(page, item).waitFor({ state: 'detached' });
  }
  await person.type('.player-manager-add [name="itemId"]', itemId);
  await person.click('.player-manager-add button[type="submit"]');
  await bagRow(page, itemId).waitFor();
};

export { accountName, authorWeapon, bagRow, giveItem, hotReload, openOfflineProfile, playWorld };
