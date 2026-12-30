import { describe, it, expect } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {
  RELEASE_SOURCES_VARIABLE,
  SOURCE_LOCK_FILE,
  SOURCE_LOCK_VERSION,
  lockedSource,
  productCheckoutPath,
  readSourceLock,
  readSourceLockFile,
  verifyLockedSource,
  writeSourceLockFile,
} from '@underpostnet/runtime/release';

const revision = (digit) => digit.repeat(40);
const sources = {
  widget: { repository: 'acme/widget', revision: revision('b') },
  content: {
    repository: 'acme/content',
    revision: revision('a'),
    artifact: { digest: `sha256:${'c'.repeat(64)}` },
  },
};
const lock = readSourceLock({ lockVersion: SOURCE_LOCK_VERSION, sources });

describe('the source lock', () => {
  it('pins each source by exact revision, an artifact by digest, in name order', () => {
    expect(SOURCE_LOCK_FILE).toBe('underpost.lock.json');
    expect(Object.keys(lock.sources)).toEqual(['content', 'widget']);
    expect(lockedSource(lock, 'content')).toEqual(sources.content);
    expect(() => lockedSource(lock, 'audio')).toThrow('underpost.lock.json pins no audio');
  });

  it('writes the canonical document and reads it back', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'source-lock-')), SOURCE_LOCK_FILE);
    try {
      expect(writeSourceLockFile(file, { widget: sources.widget, content: sources.content })).toEqual(lock);
      expect(fs.readFileSync(file, 'utf8')).toBe(`${JSON.stringify(lock, null, 2)}\n`);
      expect(readSourceLockFile(file)).toEqual(lock);
    } finally {
      fs.removeSync(path.dirname(file));
    }
    expect(() => readSourceLockFile(file)).toThrow(`No underpost.lock.json at ${file}`);
  });

  it.each([
    [null, 'is not an object'],
    [{ lockVersion: 1, sources }, 'lockVersion 1 is not 2'],
    [{ lockVersion: 2, sources, deployId: 'dd-x' }, 'unknown field deployId'],
    [{ lockVersion: 2, sources: {} }, 'pins no source'],
    [{ lockVersion: 2, sources: { Widget: sources.widget } }, '"Widget" is not a repository name'],
    [
      { lockVersion: 2, sources: { widget: { ...sources.widget, repository: 'acme/widget-private' } } },
      'public owner/name',
    ],
    [{ lockVersion: 2, sources: { widget: { ...sources.widget, revision: 'main' } } }, 'exact 40-character'],
    [{ lockVersion: 2, sources: { widget: { ...sources.widget, branch: 'main' } } }, 'unknown field branch'],
    [
      { lockVersion: 2, sources: { content: { ...sources.content, artifact: { version: '1.0.0', digest: 'x' } } } },
      'unknown field version',
    ],
    [
      { lockVersion: 2, sources: { content: { ...sources.content, artifact: { digest: 'x' } } } },
      'not a sha256 digest',
    ],
  ])('refuses a document that names no exact input: %j', (document, message) => {
    expect(() => readSourceLock(document)).toThrow(message);
  });

  it('accepts the source it pins, and names every field another source changes', () => {
    expect(() => verifyLockedSource(lock, 'widget', sources.widget)).not.toThrow();
    expect(() =>
      verifyLockedSource(lock, 'content', { ...sources.content, revision: revision('d'), artifact: undefined }),
    ).toThrow(
      `content is not the locked one: revision ${revision('d')} (lock: ${revision('a')}), ` +
        `artifact digest undefined (lock: sha256:${'c'.repeat(64)})`,
    );
  });
});

describe('the product checkout of a private release', () => {
  it('is the nested checkout, unless the host deploys a release that names its checkouts', () => {
    const previous = process.env[RELEASE_SOURCES_VARIABLE];
    try {
      delete process.env[RELEASE_SOURCES_VARIABLE];
      expect(productCheckoutPath('cyberia-server')).toBe('./cyberia-server');
      expect(productCheckoutPath('cyberia-content', '/home/dd/engine/')).toBe('/home/dd/engine/cyberia-content');
      process.env[RELEASE_SOURCES_VARIABLE] = '/state/releases/rel-1/checkouts';
      expect(productCheckoutPath('cyberia-server')).toBe('/state/releases/rel-1/checkouts/cyberia-server');
      expect(productCheckoutPath('cyberia-content', '/home/dd/engine')).toBe(
        '/state/releases/rel-1/checkouts/cyberia-content',
      );
    } finally {
      if (previous === undefined) delete process.env[RELEASE_SOURCES_VARIABLE];
      else process.env[RELEASE_SOURCES_VARIABLE] = previous;
    }
  });
});
