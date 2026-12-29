'use strict';

/**
 * @module test/support/npm-publication
 * @description Runs a publish step of a workflow against a stub of npm, in a scratch directory.
 */

import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const VERSION = '1.2.3';

/** `view` answers from `registry/`, `pkg set` keeps the identity it gets, `publish` records it with its arguments. */
const NPM_STUB = `#!/bin/sh
case "$1" in
  view) cat "$STUB/registry/$2" 2>/dev/null ;;
  pkg) echo "$3 $4" > identity ;;
  publish) case "$2" in ./*) directory=$2 ;; *) directory=. ;; esac
    shift
    echo "$(cat "$directory/identity") $*" >> "$STUB/calls" ;;
esac
`;

/**
 * @param {object} params
 * @param {string} params.run The script of the step.
 * @param {string} params.repository The repository the workflow runs in.
 * @param {string[]} [params.directories] The directories that hold a manifest.
 * @param {object} [params.env] The environment the workflow gives to the step.
 * @param {string} [params.tag] The tag that started the workflow.
 * @param {object} [params.registry] A published name and the commit of its version; the workflow runs commit `sha`.
 * @returns {{status: number, calls: string[]}} The exit status, and each publication with its identity.
 */
const runPublishStep = ({ run, repository, directories = ['.'], env = {}, tag = `v${VERSION}`, registry = {} }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'npm-publication-'));
  try {
    for (const directory of directories)
      fs.outputJsonSync(nodePath.join(scratch, directory, 'package.json'), { version: VERSION });
    for (const [name, commit] of Object.entries(registry))
      fs.outputFileSync(nodePath.join(scratch, 'registry', `${name}@${VERSION}`), commit);
    fs.outputFileSync(nodePath.join(scratch, 'calls'), '');
    fs.outputFileSync(nodePath.join(scratch, 'bin/npm'), NPM_STUB, { mode: 0o755 });
    const { status } = spawnSync('bash', ['-c', run], {
      cwd: scratch,
      stdio: 'ignore',
      env: {
        PATH: `${nodePath.join(scratch, 'bin')}:${process.env.PATH}`,
        STUB: scratch,
        GITHUB_REF_NAME: tag,
        GITHUB_REPOSITORY: repository,
        GITHUB_REPOSITORY_OWNER: repository.split('/')[0],
        GITHUB_SHA: 'sha',
        ...env,
      },
    });
    return { status, calls: fs.readFileSync(nodePath.join(scratch, 'calls'), 'utf8').split('\n').filter(Boolean) };
  } finally {
    fs.removeSync(scratch);
  }
};

export { runPublishStep };
