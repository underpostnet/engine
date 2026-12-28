'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import http from 'node:http';
import nodePath from 'node:path';
import os from 'node:os';
import { browserExecutable, launchBrowser, openJourney } from '../src/playwright.js';

const PAGE = `<!doctype html><title>start</title>
  <button style="display:none">hidden twin</button><input value="old text"><button>Save</button>
  <script>
    const presses = (window.presses = []);
    for (const type of ['mousedown', 'keydown'])
      addEventListener(type, ({ isTrusted, target }) => presses.push([type, isTrusted, target.tagName]));
    document.querySelectorAll('button')[1].onclick = () => (document.title = document.querySelector('input').value);
  </script>`;

const executable = await browserExecutable();

describe('the browser of the host', () => {
  const configured = process.env.UNDERPOST_BROWSER_BIN;
  afterEach(() => {
    if (configured === undefined) delete process.env.UNDERPOST_BROWSER_BIN;
    else process.env.UNDERPOST_BROWSER_BIN = configured;
  });

  it('names the install command when the host has no browser', async () => {
    process.env.UNDERPOST_BROWSER_BIN = '/nonexistent/browser';
    expect(await browserExecutable()).to.equal(null);
    const error = await launchBrowser().catch((failure) => failure);
    expect(error.message).to.include('npx pwa-builder browser install');
  });
});

describe.skipIf(!executable)('a journey', () => {
  let server;
  let journey;
  let artifacts;

  beforeAll(async () => {
    artifacts = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pwa-builder-journey-'));
    server = http.createServer((_, res) => res.setHeader('Content-Type', 'text/html').end(PAGE));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    journey = await openJourney({
      name: 'fixture',
      url: `http://127.0.0.1:${server.address().port}/`,
      artifacts,
      launch: { headless: true },
    });
  }, 30000);

  afterAll(async () => {
    await journey?.close();
    server?.close();
    fs.removeSync(artifacts);
  });

  it('acts on what the page shows with real presses, and replaces the text of a field', async () => {
    const { page, person, step } = journey;
    await step('Write', () => person.type('input', 'new text'));
    await step('Save', () => person.click('button'));
    expect(await page.title()).to.equal('new text');
    const presses = await page.evaluate(() => window.presses);
    expect(presses.every(([, trusted]) => trusted)).to.equal(true);
    expect(presses.filter(([type]) => type === 'mousedown').map(([, , tag]) => tag)).to.deep.equal(['INPUT', 'BUTTON']);
  }, 20000);

  it('names the step that fails and leaves its screenshot', async () => {
    const { step } = journey;
    const error = await step('Break', () => Promise.reject(new Error('no door'))).catch((failure) => failure);
    expect(error.message).to.include('fixture 3, Break: no door');
    expect(fs.existsSync(nodePath.join(artifacts, 'fixture-3.png'))).to.equal(true);
  }, 20000);
});
