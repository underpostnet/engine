'use strict';

import { expect } from 'chai';
import { vi } from 'vitest';
import { shellHarness } from '../../../support/shell-harness.js';
import SELinuxService, {
  runSELinuxCommands,
  selinuxContainerSharedContextCommandsFactory,
  selinuxEnforcingCommandsFactory,
  selinuxFileContextCommandFactory,
  selinuxRestoreconCommandFactory,
  selinuxSshContextCommandsFactory,
  selinuxSshPortCommandsFactory,
  shellArgumentFactory,
} from '../../../../packages/underpost-cli/src/server/security/selinux.js';
import { shellExec } from '../../../../packages/underpost-cli/src/server/runtime/process.js';

describe('SELinux utilities', () => {
  it('provides one canonical class API with named factory aliases', () => {
    expect(SELinuxService.selinuxEnforcingCommandsFactory).to.equal(selinuxEnforcingCommandsFactory);
    expect(SELinuxService.runSELinuxCommands).to.equal(runSELinuxCommands);
    expect(SELinuxService.shellArgumentFactory).to.equal(shellArgumentFactory);
  });

  it('quotes shell arguments and restores policy contexts', () => {
    expect(shellArgumentFactory("/home/o'hara/.ssh")).to.equal("'/home/o'\"'\"'hara/.ssh'");
    const command = selinuxRestoreconCommandFactory(['/root/.ssh', '/etc/sudoers.d/90-underpost-admin']);
    expect(command).to.include("restorecon -RF '/root/.ssh'");
    expect(command).to.include("restorecon -RF '/etc/sudoers.d/90-underpost-admin'");
  });

  it('shares container-mounted host paths with a persistent container_file_t mapping', () => {
    const commands = selinuxContainerSharedContextCommandsFactory(['/etc/kubernetes', '/var/lib/etcd']);
    expect(commands).to.have.length(3);
    expect(commands[0]).to.include("semanage fcontext -a -t container_file_t '/etc/kubernetes(/.*)?'");
    expect(commands[0]).to.include("semanage fcontext -m -t container_file_t '/etc/kubernetes(/.*)?'");
    expect(commands[1]).to.include("container_file_t '/var/lib/etcd(/.*)?'");
    expect(commands[2]).to.include("restorecon -RF '/etc/kubernetes'");
    expect(() => selinuxContainerSharedContextCommandsFactory([])).to.throw(TypeError);
  });

  it('requires both a path and a type for file context mappings', () => {
    expect(() => selinuxFileContextCommandFactory('', { type: 'container_file_t' })).to.throw(TypeError);
    expect(() => selinuxFileContextCommandFactory('/var/lib/etcd', {})).to.throw(TypeError);
  });

  it('adds persistent mappings only for non-standard SSH homes', () => {
    expect(selinuxSshContextCommandsFactory({ sshDirectory: '/home/admin/.ssh' })).to.have.length(1);
    expect(selinuxSshContextCommandsFactory({ sshDirectory: '/srv/admin/.ssh' })[0]).to.include(
      'semanage fcontext -a -t ssh_home_t',
    );
  });

  it('restores requested contexts before activating Enforcing mode', () => {
    const commands = selinuxEnforcingCommandsFactory({ restorePaths: ['/var/lib/containerd'] });
    expect(commands[1]).to.include('touch /.autorelabel');
    expect(commands[2]).to.include('restorecon');
    expect(commands[3]).to.include('setenforce 1');
  });

  it('maps only custom SSH ports and validates the port range', () => {
    expect(selinuxSshPortCommandsFactory({ port: 22 })).to.deep.equal([]);
    expect(selinuxSshPortCommandsFactory({ port: 2222 })[0]).to.include('semanage port -a -t ssh_port_t -p tcp 2222');
    expect(() => selinuxSshPortCommandsFactory({ port: 70000 })).to.throw(RangeError);
  });

  it('gives its executor each generated command with the reason it needs root', () => {
    const executed = [];
    runSELinuxCommands(['one', 'two'], { execute: (...call) => executed.push(call) });
    expect(executed).to.deep.equal([
      ['one', { privileged: 'applies SELinux policy' }],
      ['two', { privileged: 'applies SELinux policy' }],
    ]);
    expect(() => runSELinuxCommands(['one'])).to.throw(TypeError);
  });

  it('runs through the privilege boundary of shellExec on this host', () => {
    vi.stubEnv('CI', 'true');
    const harness = shellHarness();
    try {
      runSELinuxCommands(['setenforce 1'], { execute: shellExec });
      expect(harness.calls).to.have.length(1);
      expect(harness.calls[0]).to.match(/^'sudo' '-n' '--' 'env' '[^']*' '\/bin\/sh' '-c' 'setenforce 1'$/);
    } finally {
      harness.restore();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});
