'use strict';

import { expect } from 'chai';
import { LAMPP_SCRIPT_PATCHES, LamppService } from '../../../src/projects/lampp/runtime/lampp.js';

// The lines of the XAMPP 8.2.12 control script that the edits change.
const SCRIPT = [
  '\tif testport 80',
  '\tif test $ssl -eq 1 && testport 443',
  '\tcase $osguess in',
  '\texport LD_ASSUME_KERNEL=2.2.5',
  '',
].join('\n');

describe('XAMPP control script edits', () => {
  it('disables the port probes and the kernel the script assumes on Red Hat Linux 9', () => {
    const patched = LamppService.patchScript(SCRIPT);
    expect(patched).to.include('\tif testport 80 && false');
    expect(patched).to.include('testport 443 && false');
    expect(patched).to.not.include('export LD_ASSUME_KERNEL');
    expect(LamppService.scriptPatched(patched)).to.equal(true);
    expect(LamppService.scriptPatched(SCRIPT)).to.equal(false);
  });

  it('changes nothing on a second run', () => {
    const patched = LamppService.patchScript(SCRIPT);
    expect(LamppService.patchScript(patched)).to.equal(patched);
  });

  it('stops on a script that holds neither a line nor its edit', () => {
    expect(() => LamppService.patchScript(SCRIPT.replace('testport 80', 'probe 80'))).to.throw(/no 'testport 80'/);
  });

  it('has one edit per line it changes', () => {
    expect(LAMPP_SCRIPT_PATCHES.map(([find]) => find.trim())).to.deep.equal([
      'testport 443',
      'testport 80',
      'export LD_ASSUME_KERNEL=2.2.5',
    ]);
  });
});
