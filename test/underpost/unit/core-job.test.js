'use strict';

import { expect } from 'chai';
import catalog from '../../../src/runtime/core-job/catalog-core-job.js';
import { jobRequestOf } from '../../../src/runtime/core-job/job.js';
import UnderpostCron from '../../../packages/underpost-cli/src/server/ops/cron.js';

const refused = (argv) => {
  try {
    jobRequestOf(argv);
  } catch (error) {
    return error.expected === true ? error.message : `unexpected: ${error.message}`;
  }
  return '';
};

describe('Core Job runtime', () => {
  it('runs a job of its catalog only, with a deploy list, --dry-run and --cluster only', () => {
    expect(jobRequestOf(['backup'])).to.deep.equal({ job: 'backup', deployList: '', options: {} });
    expect(jobRequestOf(['dns', 'dd-core,dd-test', '--dry-run', '--cluster', 'kubeadm'])).to.deep.equal({
      job: 'dns',
      deployList: 'dd-core,dd-test',
      options: { dryRun: true, kubeadm: true },
    });
    expect(refused(['backup;id'])).to.match(/is not a job/);
    expect(refused(['deploy'])).to.match(/is not a job/);
    expect(refused(['__proto__'])).to.match(/is not a job/);
    expect(refused([])).to.match(/is not a job/);
    expect(refused(['backup', '--cmd', 'id'])).to.match(/--cmd is not an option/);
    for (const list of ['dd-a;rm -rf /', 'dd']) expect(refused(['backup', list])).to.match(/is not a deploy list/);
    expect(refused(['backup', 'dd-a', 'extra'])).to.match(/unexpected arguments/);
    expect(refused(['backup', '--cluster', 'eks'])).to.match(/--cluster takes/);
  });

  it('lists only jobs the Core cron API runs, and mounts no cluster credential', () => {
    expect(Object.keys(catalog.jobs).filter((job) => !Object.hasOwn(UnderpostCron.JOB, job))).to.deep.equal([]);
    expect(catalog.cluster).to.equal('none');
    expect(catalog.entryPoints).to.deep.equal(['src/runtime/core-job/job.js']);
    for (const job of Object.values(catalog.jobs))
      expect(job.secrets.every((secret) => Object.hasOwn(catalog.secrets, secret))).to.equal(true);
  });
});
