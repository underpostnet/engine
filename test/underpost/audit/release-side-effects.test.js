'use strict';

import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import nodePath from 'node:path';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));
// A file the work tree removed is no source, with or without the commit that records its removal.
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter((file) => file && fs.existsSync(nodePath.join(ROOT, file)));
const read = (file) => fs.readFileSync(nodePath.join(ROOT, file), 'utf8');
const matches = (files, pattern) =>
  files.flatMap((file) =>
    read(file)
      .split('\n')
      .flatMap((line, index) => (pattern.test(line) ? [`${file}:${index + 1}`] : [])),
  );

/** Instructions, scripts and workflows: what an operator or a job runs. */
const RUNNABLE = tracked.filter(
  (file) =>
    /\.(md|sh|ya?ml)$/.test(file) &&
    !/(^|\/)(test|CHANGELOG\.md$)/.test(file) &&
    !/\/docs\/underpost\/(lab-notes|engineering-journal)\//.test(file),
);

/** The scripts a private deploy runs on the control host. */
const PRIVATE_DEPLOY = tracked.filter((file) =>
  /^deploy\/(dd-cyberia\/sync-deploy|cyberia-server\/deploy|cyberia-client\/deploy|lib\/[a-z-]+)\.sh$/.test(file),
);

describe('release side effects', () => {
  it('never pushes the protected branch of a public repository', () => {
    expect(matches(RUNNABLE, /git push\b[^#\n]*\b(origin|upstream)\s+(HEAD:)?(master|main)\b/)).to.deep.equal([]);
  });

  it('keeps the private deploy free of Git pushes, package and image publication and workflow dispatches', () => {
    expect(PRIVATE_DEPLOY.length).to.be.greaterThan(3);
    expect(
      matches(PRIVATE_DEPLOY, /\bgit push\b|\bnpm publish\b|\b(docker|podman) push\b|\bgithub dispatch\b|\bbin push\b/),
    ).to.deep.equal([]);
  });

  it.skipIf(!tracked.includes('bin/cyberia.js'))(
    'reads and writes the private product repositories with the source write credential only',
    () => {
      const cli = read('bin/cyberia.js');
      const publish = cli.slice(
        cli.indexOf("command('publish [names...]')"),
        cli.indexOf("command('clean [names...]')"),
      );
      expect(publish).to.include("channel === 'private' ? credentialFileToken('source-write') : undefined");
      const calls = publish.match(/(?:'ls-remote'|fetchRepository\(|publishCheckout\().*/g);
      expect(calls).to.have.length(3);
      for (const call of calls) expect(call).to.match(/\btoken }/);
      // A refused read is an error, never an empty repository.
      expect(publish).to.not.include('allowFailure');
    },
  );

  it('selects a channel with --channel only', () => {
    const sources = tracked.filter((file) => /\.(js|mjs|sh|md|ya?ml)$/.test(file) && !/^test\//.test(file));
    expect(
      matches(
        // An ADR names the flags it retires.
        sources.filter((file) => !/\/docs\/underpost\/adr\//.test(file)),
        /--update-private\b|--private-source\b(?!-)|--private-test-repo\b|release publish[^\n]*\s--private\b/,
      ),
    ).to.deep.equal([]);
  });

  it('registers no candidate command and documents none', () => {
    expect(read('packages/underpost-cli/src/cli/index.js')).to.not.match(/\.command\('candidate'\)/);
    const active = tracked.filter((file) => /\.(md|js)$/.test(file) && !/(^test\/|adr\/0025-)/.test(file));
    expect(matches(active, /underpost candidate|bin candidate|candidate (create|verify|apply)\b/)).to.deep.equal([]);
  });

  it('publishes workload configuration only through the explicit bin/build --conf operation', () => {
    const scripts = tracked.filter((file) => /^deploy\/.+\.sh$/.test(file));
    expect(matches(scripts, /bin\/build\b[^#\n]*--conf\b/)).to.deep.equal([]);
    const sources = tracked.filter((file) => /\.(js|mjs)$/.test(file) && !/^test\//.test(file));
    expect(matches(sources, /\bpublishWorkloadConfig\(/)).to.have.members([
      'bin/build.js:' +
        (read('bin/build.js')
          .split('\n')
          .findIndex((line) => line.includes('publishWorkloadConfig(')) +
          1),
    ]);
    expect(
      matches(
        sources,
        /\bsyncPrivateConf\b|\bprivateConfUpdate\b|disablePrivateConfUpdate|disable-private-conf-update/,
      ),
    ).to.deep.equal([]);
    // `underpost new --sync-conf` is the one other caller: an explicit operator command.
    expect(matches(sources, /bin\/build \$\{[^}]+\} --conf\b/)).to.deep.equal([
      'packages/underpost-cli/src/cli/repository.js:' +
        (read('packages/underpost-cli/src/cli/repository.js')
          .split('\n')
          .findIndex((line) => /bin\/build \$\{[^}]+\} --conf\b/.test(line)) +
          1),
    ]);
  });

  it('holds no code path that creates, renames, deletes, archives, transfers or changes the visibility of a repository', () => {
    const code = tracked.filter(
      (file) => /\.(js|mjs|sh|ya?ml)$/.test(file) && !/^test\/|\/test\//.test(file) && !/^\.github\//.test(file),
    );
    expect(
      matches(
        code,
        /\bgh\s+repo\s+(create|rename|delete|archive|unarchive|edit|fork)\b|\bgh\s+api\b[^#\n]*-X\s*(POST|PATCH|DELETE)\b[^#\n]*\/repos\b|githubRequest\(\s*'(POST|PATCH|PUT|DELETE)',\s*[`'](\/repos\/\$\{[^}]+\}(\/\$\{[^}]+\})?|\/user\/repos|\/orgs\/[^/`']+\/repos|\/repos\/[^`']*\/(transfer|generate))[`']/,
      ),
    ).to.deep.equal([]);
  });

  it('publishes each private projection through one publisher, a destination check and a plain one-ref push', () => {
    const conf = read('packages/underpost-cli/src/server/runtime/conf.js');
    for (const [name, role] of [
      ['publishWorkloadConfig', 'workload-config'],
      ['updatePrivateEngineSourceRepo', 'private-source-channel'],
    ]) {
      const start = conf.indexOf(`const ${name} = async`);
      const body = conf.slice(start, conf.indexOf('\n};\n', start));
      expect(body, name).to.include('return publishProjection({');
      expect(body, name).to.include(`role: '${role}'`);
      expect(body, name).to.not.match(/pushRepository\(|commitChanges\(|cloneRepository\(/);
    }
    const publisher = read('packages/underpost-cli/src/server/release/projection-publisher.js');
    expect(publisher.indexOf('await assertPrivateDestination(')).to.be.lessThan(publisher.indexOf("git(['push'"));
    expect(publisher).to.include(
      "git(['push', '--porcelain', '--no-follow-tags', '--', url, `${commit}:refs/heads/${branch}`]",
    );
    expect(publisher).to.not.match(/--force|--mirror|--all\b|--tags\b|--delete|--prune|\+refs\//);
  });

  it.skipIf(!tracked.includes('deploy/dd-cyberia/sync-deploy.sh'))(
    'starts the dd-cyberia pods with no clone and no GitHub credential',
    () => {
      const rollout = [
        'deploy/dd-cyberia/sync-deploy.sh',
        'deploy/cyberia-server/deploy.sh',
        'deploy/cyberia-client/deploy.sh',
      ];
      // The image build reads the host credential as a BuildKit secret; no pod receives it.
      expect(
        matches(rollout, /underpost clone|pod_bootstrap_cmd|--cmd\b|(?<!github_token=)GITHUB_TOKEN/),
      ).to.deep.equal([]);
    },
  );
});
