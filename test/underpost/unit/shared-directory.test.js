'use strict';

import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { shareDirectory, sharePlanFactory } from '../../../packages/underpost-cli/src/server/ops/shared-directory.js';
import { shellHarness } from '../../support/shell-harness.js';

describe('shareDirectory', () => {
  let root;
  let harness;
  const user = os.userInfo().username;
  const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-shared-dir-'));
    harness = shellHarness();
  });

  afterEach(() => {
    harness.restore();
    fs.removeSync(root);
  });

  it.each([false, true])('acts as root on the absolute path of a relative one (addUser %s)', (addUser) => {
    shareDirectory({ dir: path.relative(process.cwd(), root), user, group, addUser });

    const acl = harness.calls.filter((command) => command.includes('setfacl'));
    expect(acl).to.not.be.empty;
    for (const command of acl) {
      expect(command).to.include(root);
      // The privilege boundary elevates the command: it embeds no sudo of its own.
      expect(command.startsWith("'sudo'"), command).to.equal(true);
      expect(command).to.not.include('sudo setfacl');
    }
  });

  it('refuses a user or a group that is not a host account name', () => {
    expect(() => sharePlanFactory({ dir: root, user: 'a;b' })).to.throw('Not a host user name: a;b');
    expect(() => sharePlanFactory({ dir: root, group: '$(id)' })).to.throw('Not a host group name: $(id)');
  });

  it('ends the find -exec of a new user with an escaped semicolon', () => {
    const [, find] = sharePlanFactory({ dir: root, user, group, addUser: true });
    expect(find.endsWith(String.raw`{} \;`)).to.equal(true);
  });

  it('runs nothing on a dry run and returns the plan', () => {
    const result = shareDirectory({ dir: root, user, group, dryRun: true });
    expect(result.dryRun).to.equal(true);
    expect(result.plan).to.have.length(6);
    expect(harness.calls).to.deep.equal([]);
  });
});
