/**
 * A Playwright browser on the host, driven as a person drives it. The window is visible by default, a drawn pointer
 * shows each move and press, and text comes one key at a time. The application gives `playwright-core`; the browser
 * comes from `pwa-builder browser install`, or from `UNDERPOST_BROWSER_BIN`.
 * @module @underpostnet/pwa-builder/playwright
 * @namespace BuilderPlaywright
 */

import fs from 'fs-extra';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { builderLogger } from './builder-host.js';

const logger = builderLogger(import.meta);

/** The size of the page: a fixed one keeps each run the same to the eye and to a canvas application. */
const VIEWPORT = Object.freeze({ width: 1280, height: 800 });

/**
 * The pace of a person, in milliseconds: a key, a press of the pointer, and the time between two actions. A canvas
 * application reads the pointer one time for each frame, so a press lasts longer than a slow frame.
 */
const PACE = Object.freeze({ key: 25, press: 90, settle: 120 });

/** The points of one pointer move, one for each frame. */
const POINTER_STEPS = 12;

const loadPlaywright = () => import('playwright-core').catch(() => null);

/**
 * The browser of this host.
 * @returns {Promise<string|null>} The executable, or null without `playwright-core` or an installed browser.
 * @memberof BuilderPlaywright
 */
const browserExecutable = async () => {
  const playwright = await loadPlaywright();
  if (!playwright) return null;
  const executable = process.env.UNDERPOST_BROWSER_BIN || playwright.chromium.executablePath();
  return fs.existsSync(executable) ? executable : null;
};

/**
 * Installs the Chromium of the installed Playwright version for the user of this process.
 * @returns {Promise<string>} The executable.
 * @throws {Error} When the application has no `playwright-core`, or the download fails.
 * @memberof BuilderPlaywright
 */
const installBrowser = async () => {
  const playwright = await loadPlaywright();
  if (!playwright) throw new Error('[pwa-builder] a browser needs playwright-core in the application');
  const cli = nodePath.join(nodePath.dirname(createRequire(import.meta.url).resolve('playwright-core')), 'cli.js');
  const { status } = spawnSync(process.execPath, [cli, 'install', '--no-shell', 'chromium'], { stdio: 'inherit' });
  if (status !== 0) throw new Error('[pwa-builder] the browser download failed');
  return playwright.chromium.executablePath();
};

/**
 * Starts the browser of this host.
 * @param {import('playwright-core').LaunchOptions} [options] - `headless: true` hides the window.
 * @returns {Promise<import('playwright-core').Browser>}
 * @throws {Error} When this user has no browser.
 * @memberof BuilderPlaywright
 */
const launchBrowser = async (options = {}) => {
  const executablePath = await browserExecutable();
  if (!executablePath)
    throw new Error(
      `[pwa-builder] the user ${os.userInfo().username} has no browser: as the user of the desktop session, run ` +
        '"npx pwa-builder browser install" and then this command',
    );
  const { chromium } = await loadPlaywright();
  return chromium.launch({ headless: false, executablePath, ...options });
};

/** Draws the pointer of Playwright in the page, which moves no pointer of the desktop. */
const drawPointer = () => {
  if (window.top !== window) return;
  const pointer = document.createElement('div');
  Object.assign(pointer.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    width: '22px',
    height: '22px',
    margin: '-11px 0 0 -11px',
    border: '2px solid #fff',
    borderRadius: '50%',
    background: 'rgba(255, 196, 0, 0.45)',
    boxShadow: '0 0 0 1px #000',
    pointerEvents: 'none',
    zIndex: '2147483647',
  });
  const move = ({ clientX, clientY }) => {
    if (!pointer.isConnected) document.documentElement.append(pointer);
    pointer.style.transform = `translate(${clientX}px, ${clientY}px)`;
  };
  const press = (background) => () => (pointer.style.background = background);
  addEventListener('mousemove', move, true);
  addEventListener('mousedown', press('rgba(255, 40, 40, 0.8)'), true);
  addEventListener('mouseup', press('rgba(255, 196, 0, 0.45)'), true);
};

/**
 * A person at a page: each action moves the pointer or presses keys, and none calls the application.
 * A target is a selector or a Playwright locator.
 * @param {import('playwright-core').Page} page
 * @returns {object} `clickAt`, `click`, `press`, `type` and `pause`.
 * @memberof BuilderPlaywright
 */
const personFactory = (page) => {
  /** The first visible match: a person acts on what the page shows. */
  const locate = (target) =>
    (typeof target === 'string' ? page.locator(target) : target).filter({ visible: true }).first();
  const pause = (ms = PACE.settle) => delay(ms);

  const clickAt = async (x, y) => {
    await page.mouse.move(x, y, { steps: POINTER_STEPS });
    await page.mouse.down();
    await pause(PACE.press);
    await page.mouse.up();
    await pause();
  };

  // Playwright refuses a press that another element would receive.
  const click = async (target) => {
    await locate(target).click({ steps: POINTER_STEPS, delay: PACE.press });
    await pause();
  };

  const press = async (key) => {
    await page.keyboard.press(key, { delay: PACE.key });
    await pause(PACE.key);
  };

  /** Replaces the text of a field. */
  const type = async (target, text) => {
    await click(target);
    await press('ControlOrMeta+a');
    await page.keyboard.type(`${text}`, { delay: PACE.key });
    await pause();
  };

  return Object.freeze({ clickAt, click, press, type, pause });
};

/**
 * Opens a page for a person at an address. Each step of the journey has a number and a title in the log, and leaves a
 * screenshot when it fails.
 * @param {object} params
 * @param {string} params.name - The journey, which names its screenshots.
 * @param {string} params.url - The address a person types to start.
 * @param {string} [params.artifacts='build/journeys'] - The directory of the screenshots.
 * @param {import('playwright-core').LaunchOptions} [params.launch] - Options of the browser.
 * @returns {Promise<{page: import('playwright-core').Page, person: ReturnType<typeof personFactory>,
 *   step: (title: string, action: Function) => Promise<any>, close: () => Promise<void>}>}
 * @memberof BuilderPlaywright
 */
const openJourney = async ({ name, url, artifacts = 'build/journeys', launch }) => {
  const browser = await launchBrowser(launch);
  const context = await browser.newContext({ viewport: VIEWPORT });
  await context.addInitScript(drawPointer);
  const page = await context.newPage();
  let number = 0;
  const step = async (title, action) => {
    number += 1;
    logger.info(`${name} ${number}: ${title}`);
    try {
      return await action();
    } catch (error) {
      const path = nodePath.resolve(artifacts, `${name}-${number}.png`);
      await page.screenshot({ path }).catch(() => {});
      throw new Error(`${name} ${number}, ${title}: ${error.message} (${path})`, { cause: error });
    }
  };
  try {
    await page.goto(url);
  } catch (error) {
    await browser.close();
    throw error;
  }
  return { page, person: personFactory(page), step, close: () => browser.close() };
};

export { VIEWPORT, browserExecutable, installBrowser, launchBrowser, openJourney, personFactory };
