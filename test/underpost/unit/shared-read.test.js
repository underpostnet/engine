/**
 * Shared reads of the client services: concurrent reads of one URL send one request, each caller gets
 * its own copy, and nothing stays once the request ends.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/client/components/core/Auth.js', () => ({ Auth: {} }));
vi.mock('../../../src/client/components/core/Logger.js', () => ({
  loggerFactory: () => ({ info: () => {}, error: () => {}, warn: () => {} }),
}));
vi.mock('../../../src/client/components/core/Router.js', () => ({ getProxyPath: () => '/' }));
vi.mock('../../../src/client/components/core/BuildManifest.js', () => ({ buildManifest: {} }));
vi.mock('../../../src/client/services/user/GuestService.js', () => ({ GuestService: {} }));

const { sharedRead } = await import('../../../src/client/services/core/CoreService.js');

/** A read that answers when `release` runs, and counts its requests. */
const deferredRead = () => {
  const read = vi.fn();
  let release;
  read.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  return { read, release: (answer) => release(answer) };
};

describe('a shared read', () => {
  it('sends one request for concurrent reads of one URL, and gives each caller its own copy', async () => {
    const { read, release } = deferredRead();
    const readers = Array.from({ length: 8 }, () => sharedRead('/api/v1/cyberia-saga-workflow/w1', read));
    release({ status: 'success', data: { stage: 'draft' } });
    const answers = await Promise.all(readers);
    expect(read).toHaveBeenCalledTimes(1);
    expect(answers.every((answer) => answer.data.stage === 'draft')).toBe(true);
    answers[0].data.stage = 'changed';
    expect(answers[1].data.stage).toBe('draft');
  });

  it('reads again once the request ended, and keeps different URLs apart', async () => {
    const read = vi.fn(async () => ({ status: 'success' }));
    await sharedRead('/a', read);
    await sharedRead('/a', read);
    await Promise.all([sharedRead('/a', read), sharedRead('/b', read)]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('lets a failed request fail each caller, and the next read ask again', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ status: 'success' });
    const failed = await Promise.allSettled([sharedRead('/c', read), sharedRead('/c', read)]);
    expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(await sharedRead('/c', read)).toEqual({ status: 'success' });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
