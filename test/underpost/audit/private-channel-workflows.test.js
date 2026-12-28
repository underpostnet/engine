// A publication to a private channel starts no workflow that writes outside the repository, and the public Cyberia
// coverage path still uploads. Read from the workflows this checkout carries into the projections.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import nodePath from 'node:path';
import { pushWorkflows } from '../../../packages/underpost-cli/src/server/github/workflow-audit.js';

const directory = '.github/workflows';
const files = fs
  .readdirSync(directory)
  .map((name) => ({ path: `${directory}/${name}`, content: fs.readFileSync(nodePath.join(directory, name), 'utf8') }));
const started = (repository) =>
  pushWorkflows({ files, repository, branch: 'main' }).filter(({ risk }) => risk !== 'none');

describe('private channel workflows', () => {
  it.each(['underpostnet/engine-cyberia-private', 'underpostnet/engine-cyberia-config-private'])(
    'a push to %s main writes nothing outside the repository',
    (repository) => {
      expect(started(repository).filter(({ risk }) => risk === 'external-write')).toEqual([]);
    },
  );

  it.skipIf(!files.some(({ path }) => path.endsWith('/coverall.cyberia.ci.yml')))(
    'keeps the Coveralls upload of the public Cyberia repository',
    () => {
      const coverage = started('underpostnet/engine-cyberia').find(({ file }) => file === 'coverall.cyberia.ci.yml');
      expect(coverage).toMatchObject({ risk: 'external-write', jobs: ['test', 'upload', 'finish'] });
      expect(coverage.indicators).toContain('coveralls');
    },
  );
});
