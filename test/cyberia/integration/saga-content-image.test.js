import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasContentCheckout, hasContentSources } from '../../../src/projects/cyberia/content/content-artifact.js';
import {
  checkSagaPackage,
  generatorOptions,
  migrateSagaPackage,
  runGenerationStep,
} from '../../../src/projects/cyberia/saga/content-cli.js';

// The Saga Engine on the content layout of the engine images: the cyberia-content sources and their
// runtime dependencies without git history. The real content CLI answers the options with the runtime
// contract of this engine, migrates and checks the saga of the content, and runs the generator stages
// that need no model; a step that needs the LLM without ANTHROPIC_API_KEY is a refusal. It needs the
// cyberia-content checkout of the workspace.
const source = path.resolve('cyberia-content');

describe.skipIf(!fs.existsSync(path.join(source, 'src')) || !fs.existsSync(path.join(source, 'node_modules')))(
  'the Saga Engine on the content layout of an engine image',
  () => {
    let root;
    let saga;
    const environment = { CYBERIA_CONTENT_ROOT: process.env.CYBERIA_CONTENT_ROOT, key: process.env.ANTHROPIC_API_KEY };

    beforeAll(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberia-content-image-'));
      const files = execFileSync(
        'git',
        ['-C', source, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        {
          encoding: 'utf8',
        },
      );
      for (const file of files.split('\0').filter((name) => name && fs.existsSync(path.join(source, name))))
        fs.cpSync(path.join(source, file), path.join(root, file));
      fs.symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'));
      process.env.CYBERIA_CONTENT_ROOT = root;
      delete process.env.ANTHROPIC_API_KEY;
      const sagas = path.join(root, 'src', 'content', 'sagas');
      saga = JSON.parse(fs.readFileSync(path.join(sagas, fs.readdirSync(sagas).sort()[0]), 'utf8'));
    });

    afterAll(() => {
      if (environment.CYBERIA_CONTENT_ROOT === undefined) delete process.env.CYBERIA_CONTENT_ROOT;
      else process.env.CYBERIA_CONTENT_ROOT = environment.CYBERIA_CONTENT_ROOT;
      if (environment.key !== undefined) process.env.ANTHROPIC_API_KEY = environment.key;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('generates and checks without a checkout, and answers the options of the runtime contract of this engine', async () => {
      expect([hasContentSources(), hasContentCheckout()]).toEqual([true, false]);
      const options = await generatorOptions({ model: 'any-model', thinkingLevel: 'low' });
      expect(options.problems).toEqual(['a request does not take model, thinkingLevel']);
      expect(options.effective).toMatchObject({ loreSource: options.defaults.loreSource });
      expect(options.models).toBeUndefined();
    });

    it('migrates and checks the saga of the content as it is', async () => {
      expect(await migrateSagaPackage(saga)).toEqual(saga);
      const { findings, compiled } = await checkSagaPackage(saga);
      expect(findings).toEqual([]);
      expect(compiled.saga.code).toBe(saga.saga.code);
    });

    it('runs the generator stages that need no model, and refuses the first model call without a key', async () => {
      const { effective } = await generatorOptions({ saga: saga.saga });
      let state = { request: { ...effective, coverage: {} }, base: saga, done: [] };
      state = await runGenerationStep(await runGenerationStep(state));
      expect(state.done).toEqual(['theme', 'composition']);
      expect(state.raw.definitions).toEqual(saga.definitions);
      const themed = await runGenerationStep({ request: { ...effective, prompt: 'A relay keeper' }, done: [] });
      expect(themed.done).toEqual(['theme']);
      await expect(runGenerationStep(themed)).rejects.toThrow(
        new RangeError(
          'ANTHROPIC_API_KEY is not set: give it to the environment of this process, or to the --env-file file',
        ),
      );
    });
  },
);
