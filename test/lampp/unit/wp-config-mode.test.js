'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { vi } from 'vitest';
import { WpService } from '../../../src/projects/lampp/runtime/wp.js';

describe('wp-config.php access', () => {
  let siteRoot;

  beforeEach(() => {
    siteRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-wp-config-'));
    fs.writeFileSync(
      nodePath.join(siteRoot, 'wp-config-sample.php'),
      [
        '<?php',
        "define( 'DB_NAME', 'database_name_here' );",
        "define( 'DB_USER', 'username_here' );",
        "define( 'DB_PASSWORD', 'password_here' );",
        "define( 'DB_HOST', 'localhost' );",
        '/** Absolute path to the WordPress directory. */',
      ].join('\n'),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.removeSync(siteRoot);
  });

  it('gives the file to root, readable by the Apache group only, at mode 0640', () => {
    const chown = vi.spyOn(fs, 'chownSync').mockImplementation(() => {});
    WpService.writeWpConfig({ siteRoot, db: { host: 'db', name: 'site', user: 'wp', password: 'secret' } });
    const target = nodePath.join(siteRoot, 'wp-config.php');
    expect(fs.statSync(target).mode & 0o777).to.equal(0o640);
    const [[path, uid, gid]] = chown.mock.calls;
    expect([path, uid]).to.deep.equal([target, 0]);
    expect(gid).to.equal(Number(fs.readFileSync('/etc/group', 'utf8').match(/^daemon:[^:]*:(\d+):/m)[1]));
  });

  it('reports a site root without wp-config.php', () => {
    expect(WpService.protectWpConfig({ siteRoot })).to.equal(false);
  });
});
