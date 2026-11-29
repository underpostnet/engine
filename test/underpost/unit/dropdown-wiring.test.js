import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/client/components/core/Badge.js', () => ({ Badge: {} }));
vi.mock('../../../src/client/components/core/Css.js', () => ({ darkTheme: true, ThemeEvents: {} }));
vi.mock('../../../src/client/components/core/Input.js', () => ({ Input: { instance: async () => '' } }));
vi.mock('../../../src/client/components/core/ToggleSwitch.js', () => ({ ToggleSwitch: { Tokens: {} } }));
vi.mock('../../../src/client/components/core/Translate.js', () => ({ Translate: { instance: (key) => key } }));
vi.mock('../../../src/client/components/core/VanillaJs.js', () => ({ append: vi.fn(), s: vi.fn(), htmls: vi.fn() }));

globalThis.html ??= (parts, ...values) => parts.reduce((text, part, i) => text + part + (values[i] ?? ''), '');
const { DropDown } = await import('../../../src/client/components/core/DropDown.js');
const { s } = await import('../../../src/client/components/core/VanillaJs.js');

/** A page that holds the markup of some dropdown ids: each of their selectors finds one element. */
const page = (...ids) => {
  const elements = new Map();
  s.mockImplementation((selector) => {
    if (!ids.some((id) => selector.includes(id))) return null;
    if (!elements.has(selector)) elements.set(selector, { selector });
    return elements.get(selector);
  });
  return elements;
};
const options = (id, values, onClick = () => {}) => ({
  id,
  label: 'Palette',
  data: values.map((value) => ({ value, display: value, data: value, onClick })),
  disableSearchBox: true,
});

describe('the deferred wiring of a dropdown', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('wires its trigger and each option once its markup is in the page', async () => {
    const elements = page('wired');
    await DropDown.instance(options('wired', ['a', 'b']));
    vi.runOnlyPendingTimers();
    expect(elements.get('.dropdown-label-wired').onclick).toBeTypeOf('function');
    expect(elements.get('.dropdown-option-wired-1').onclick).toBe(
      DropDown.Tokens.wired.onClickEvents['dropdown-option-wired-1'],
    );
  });

  it('wires nothing and throws nothing when the caller drops or detaches its markup', async () => {
    page();
    await DropDown.instance(options('dropped', ['a', 'b']));
    expect(() => vi.runAllTimers()).not.toThrow();
    expect(DropDown.Tokens.dropped.onClickEvents).toEqual({});
  });

  it('leaves the newer instance of its id only its own options', async () => {
    const elements = page('shared');
    const current = vi.fn();
    await DropDown.instance(options('shared', ['a', 'b', 'c']));
    await DropDown.instance(options('shared', ['d'], current));
    vi.runOnlyPendingTimers();
    expect(Object.keys(DropDown.Tokens.shared.onClickEvents).filter((key) => /-(a|b|c)$/.test(key))).toEqual([]);
    expect(elements.get('.dropdown-option-shared-0').onclick).toBe(
      DropDown.Tokens.shared.onClickEvents['dropdown-option-d'],
    );
  });
});
