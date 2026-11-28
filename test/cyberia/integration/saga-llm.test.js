import { describe, expect, it } from 'vitest';
import { hasContentSources } from '../../../src/projects/cyberia/content/content-artifact.js';
import { checkSagaPackage, runGenerationStep } from '../../../src/projects/cyberia/saga/content-cli.js';

// Opt-in: CYBERIA_LLM_LIVE=1 runs one real generation through the content CLI, with ANTHROPIC_API_KEY
// of the environment or of the cyberia-content env, and one short premise. It costs one request per
// stage, so a routine test run never starts it.
const REQUEST = Object.freeze({
  prompt: 'A courier of the frontier outpost carries one sealed crate to a quiet relay, and a raider wants it.',
  saga: { code: 'llm-check', name: 'LLM Check', description: '' },
  spaceContext: 'physical',
  tone: 'adventure',
});
/** The most steps one generation takes: the theme, six stages, the repair and the package. */
const STEP_LIMIT = 9;

describe.skipIf(process.env.CYBERIA_LLM_LIVE !== '1' || !hasContentSources())('a real LLM generation', () => {
  it('composes a package that passes the normalization and the content rules', async () => {
    let state = { request: REQUEST, done: [] };
    const log = [];
    for (let step = 0; step < STEP_LIMIT && !state.package; step++)
      state = await runGenerationStep(state, { onLine: (line) => log.push(line) });
    expect(state.package, log.join('\n')).toBeTruthy();
    expect(state.findings, JSON.stringify(state.findings)).toEqual([]);
    const check = await checkSagaPackage(state.package);
    expect(check.findings).toEqual([]);
    expect(check.compiled.saga).toMatchObject({ code: 'llm-check', name: expect.any(String) });
    expect(check.compiled.families.quests.length).toBeGreaterThan(0);
  }, 3_600_000);
});
