import { describe, expect, it, vi } from 'vitest';

const stored = { 'default-merchant': [{ code: 'default-merchant', order: 0, text: 'Welcome.' }] };
vi.mock('../../../src/db/database-provider.js', () => ({
  DataBaseProviderService: {
    getModel: () => ({
      find: ({ code }) => ({ sort: () => ({ lean: async () => stored[code] ?? [] }) }),
    }),
  },
}));
vi.mock('../../../src/projects/cyberia/content/content-artifact.js', () => ({
  contentArtifact: () => ({ foundation: { dialogues: [{ code: 'default-coin', order: 0, text: 'A coin.' }] } }),
}));

const { CyberiaDialogueService } = await import('../../../src/api/cyberia-dialogue/cyberia-dialogue.service.js');
const byCode = (code) => CyberiaDialogueService.getByCode({ params: { code } }, {}, {});

describe('a dialogue read by its code', () => {
  it('answers the stored lines, else the flavor text of the foundation', async () => {
    expect(await byCode('default-merchant')).toEqual(stored['default-merchant']);
    expect(await byCode('default-coin')).toEqual([{ code: 'default-coin', order: 0, text: 'A coin.' }]);
  });

  it('answers an item with no lore as an expected 404, which the client reads as no lore', async () => {
    await expect(byCode('default-wood-drop-1')).rejects.toMatchObject({
      status: 404,
      expected: true,
      message: 'No dialogue found for code: default-wood-drop-1',
    });
  });
});
