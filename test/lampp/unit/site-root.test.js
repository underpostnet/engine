'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { vi } from 'vitest';

const state = vi.hoisted(() => ({ calls: [], reachable: true }));
vi.mock('@underpostnet/runtime/git', async (importOriginal) => ({
  ...(await importOriginal()),
  cloneRepository: vi.fn((params) => state.calls.push({ operation: 'clone', ...params })),
  githubCredential: vi.fn(() => ({ token: 'fixture', source: 'explicit' })),
  isReachable: vi.fn(() => state.reachable),
}));
vi.mock('../../../src/projects/lampp/runtime/files.js', () => ({
  chownTree: vi.fn((target, options) => state.calls.push({ operation: 'chown', target, ...options })),
}));

const { isReachable } = await import('@underpostnet/runtime/git');
const { provisionSiteRoot } = await import('../../../src/projects/lampp/runtime/site-root.js');

const SITE = { host: 'www.example.com', siteRoot: '/home/dd/netlify_example', repository: 'owner/netlify_example' };
const operations = (operation) => state.calls.filter((call) => call.operation === operation);

// A document root that was never materialized is what Apache turns into a blanket 403, and the 403 carries nothing
// naming this step: each branch that skips provisioning leaves its own log line.
describe('LAMP site root provisioning', () => {
  let commands;

  beforeEach(() => {
    Object.assign(state, { calls: [], reachable: true });
    commands = [];
    vi.spyOn(fs, 'removeSync').mockImplementation(
      (target) => target.endsWith('.tmp') || commands.push(`remove ${target}`),
    );
    vi.spyOn(fs, 'copySync').mockImplementation((from, to) => commands.push(`copy ${from} ${to}`));
    vi.spyOn(fs, 'moveSync').mockImplementation((from, to) => commands.push(`move ${from} ${to}`));
  });

  afterEach(() => vi.restoreAllMocks());

  it('separates an unresolved conf reference from an unreachable remote', () => {
    vi.mocked(isReachable).mockClear();
    for (const repository of ['', '   ', undefined, null])
      expect(provisionSiteRoot({ ...SITE, repository })).to.deep.equal({ accessible: false, cloned: false });
    // An empty reference is a conf fault, not a GitHub one: the remote is never consulted.
    expect(isReachable).not.toHaveBeenCalled();
    expect(commands).to.deep.equal([]);
  });

  it('reports an unreachable remote without touching the document root', () => {
    state.reachable = false;
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(provisionSiteRoot(SITE)).to.deep.equal({ accessible: false, cloned: false });
    expect(operations('clone')).to.deep.equal([]);
  });

  it('treats an existing checkout as provisioned and leaves it alone', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => `${target}` === '/home/dd/netlify_example/.git');
    expect(provisionSiteRoot(SITE)).to.deep.equal({ accessible: true, cloned: false });
    expect(commands).to.deep.equal([]);
  });

  it('provisions a document root the image shipped but never populated, by copy', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => `${target}` === '/home/dd/netlify_example');
    expect(provisionSiteRoot(SITE)).to.deep.equal({ accessible: true, cloned: true });
    expect(operations('clone')).to.deep.equal([
      { operation: 'clone', repository: 'owner/netlify_example', destination: '/home/dd/netlify_example.tmp' },
    ]);
    // A copy, not a rename: the path can come from the image or a mount, where a rename fails.
    expect(commands).to.include('copy /home/dd/netlify_example.tmp /home/dd/netlify_example');
    expect(commands.some((command) => command.startsWith('move'))).to.equal(false);
    expect(operations('chown')).to.deep.equal([
      {
        operation: 'chown',
        target: '/home/dd/netlify_example',
        owner: 'daemon:daemon',
        modes: { directory: '0755', file: '0755' },
      },
    ]);
  });

  it('renames the clone into place when the document root does not exist at all', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(provisionSiteRoot(SITE)).to.deep.equal({ accessible: true, cloned: true });
    expect(commands).to.include('move /home/dd/netlify_example.tmp /home/dd/netlify_example');
  });
});
