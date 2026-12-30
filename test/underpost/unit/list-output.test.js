import { afterEach, describe, expect, it, vi } from 'vitest';
import { listPrinter, listText, rowsInState } from '../../../packages/underpost-cli/src/server/runtime/list-output.js';

const ROWS = [
  { id: 'a1', size: 1500, state: 'active', pods: ['x/1', 'x/2'], digest: 'd1' },
  { id: 'b2', size: 20, state: 'inactive', pods: [], digest: '' },
  { id: 'b2', size: 20, state: 'pinned', pods: [], digest: '' },
];
const PARAMS = {
  columns: { id: 'ID', size: 'SIZE', pods: 'PODS' },
  fields: ['digest'],
  format: { size: (bytes) => `${bytes / 1000}kB` },
};

describe('list output', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints aligned plain text, and no empty cell', () => {
    expect(listText(ROWS, PARAMS)).toBe('ID  SIZE    PODS\na1  1.5kB   x/1,x/2\nb2  0.02kB  -\nb2  0.02kB  -');
  });

  it('prints the raw values of the named fields, distinct and with no head', () => {
    expect(listText(ROWS, { ...PARAMS, field: 'id' })).toBe('a1\nb2');
    expect(listText(ROWS, { ...PARAMS, field: 'id, size,digest' })).toBe('a1\t1500\td1\nb2\t20\t-');
    expect(() => listPrinter({ ...PARAMS, field: 'id,name' })).toThrow(
      '--field name: the fields are id, size, pods, digest',
    );
  });

  it('selects by state: a pinned row is in use', () => {
    const states = (options) => rowsInState(ROWS, options).map(({ state }) => state);
    expect(states({ active: true })).toEqual(['active', 'pinned']);
    expect(states({ inactive: true })).toEqual(['inactive']);
    expect(states()).toHaveLength(3);
  });

  it('keeps stdout empty for an empty list, and gives JSON an empty document', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    listPrinter({ ...PARAMS, field: 'id' })([]);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('No match.');
    listPrinter({ ...PARAMS, json: true })([]);
    expect(log).toHaveBeenCalledWith('[]');
  });
});
