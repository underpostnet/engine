// The progress of long work: its output passes as it arrives, and a status line shows while it is quiet.

import { describe, expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { durationText, withOutputStatus } from '../../../packages/underpost-cli/src/server/runtime/progress.js';

describe('the status of work that streams its output', () => {
  /** Runs `work` with a short interval and records its output and the status lines in order. */
  const follow = async (work, everyMs = 40) => {
    const seen = [];
    const result = await withOutputStatus({
      label: 'build on control-1',
      work,
      write: (name, text) => seen.push([name, text]),
      show: (text) => seen.push(['status', text]),
      everyMs,
    });
    return { result, seen, lines: seen.filter(([name]) => name === 'status').map(([, text]) => text) };
  };

  it('copies the output and returns the result, with no status line for work that ends at once', async () => {
    const { result, seen } = await follow(async (stream) => {
      stream('stdout', 'STEP 1/9\n');
      stream('stderr', 'warned\n');
      stream('stdout', '');
      return 'done';
    }, 10_000);
    expect(result).toBe('done');
    expect(seen).toEqual([
      ['stdout', 'STEP 1/9\n'],
      ['stderr', 'warned\n'],
    ]);
  });

  it('shows that work with no output runs, then the last line of its output and its age, again and again', async () => {
    const { lines } = await follow(async (stream) => {
      await delay(150);
      stream('stdout', 'STEP 1/9\n\u001b[32mSTEP 2/9:  RUN dnf\u001b[0m');
      await delay(250);
    });
    expect(lines[0]).toMatch(/^\[status\] build on control-1 {2}running 0s {2}no output yet\n$/);
    const after = lines.filter((line) => line.includes('last output'));
    expect(after.length).toBeGreaterThanOrEqual(2);
    expect(after[0]).toMatch(
      /^\n\[status\] build on control-1 {2}running 0s {2}last output 0s ago: STEP 2\/9: RUN dnf\n$/,
    );
    expect(after[1].startsWith('[status]')).toBe(true);
  });

  it('shows no status line while output arrives, and passes the failure of the work', async () => {
    const { lines } = await follow(async (stream) => {
      for (let index = 0; index < 20; index += 1) {
        stream('stdout', `line ${index}\n`);
        await delay(10);
      }
    }, 2000);
    expect(lines).toEqual([]);
    await expect(
      follow(async () => {
        throw new Error('exit 1');
      }),
    ).rejects.toThrow('exit 1');
  });

  it('writes a duration in its two largest units', () => {
    expect([0, 12_400, 250_000, 3_840_000].map(durationText)).toEqual(['0s', '12s', '4m 10s', '1h 4m']);
  });
});
