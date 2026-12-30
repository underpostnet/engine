'use strict';

import { expect } from 'chai';
import { docsPlanFactory } from '@underpostnet/pwa-builder/docs';

describe('documentation plan of a build', () => {
  it('builds the TypeDoc site in a full production build and keeps the published one otherwise', () => {
    expect(docsPlanFactory({}, 'production')).to.deep.equal({
      assets: true,
      typedoc: 'build',
      required: false,
      profile: 'heavy',
    });
    expect(docsPlanFactory({}, 'development')).to.deep.equal({
      assets: true,
      typedoc: 'skip',
      required: false,
      profile: 'heavy',
    });
    expect(docsPlanFactory({ liteBuild: true }, 'production').typedoc).to.equal('skip');
    expect(docsPlanFactory({ ssr: true }, 'production').typedoc).to.equal('skip');
    expect(docsPlanFactory()).to.deep.equal({ assets: true, typedoc: 'skip', required: false, profile: 'heavy' });
  });

  it('follows an explicit request, whose failure then fails the build', () => {
    expect(docsPlanFactory({ docs: 'build' }, 'development')).to.deep.equal({
      assets: true,
      typedoc: 'build',
      required: true,
      profile: 'heavy',
    });
    expect(docsPlanFactory({ docs: 'skip' }, 'production')).to.deep.equal({
      assets: true,
      typedoc: 'skip',
      required: true,
      profile: 'heavy',
    });
    expect(docsPlanFactory({ docsOnly: true }, 'development')).to.deep.equal({
      assets: false,
      typedoc: 'build',
      required: true,
      profile: 'heavy',
    });
    expect(docsPlanFactory({ docs: 'watch', docsOnly: true }, 'development')).to.deep.equal({
      assets: false,
      typedoc: 'watch',
      required: true,
      profile: 'heavy',
    });
    // A watch only previews: it builds no client assets, with or without --docs-only.
    expect(docsPlanFactory({ docs: 'watch' }, 'development')).to.deep.equal({
      assets: false,
      typedoc: 'watch',
      required: true,
      profile: 'heavy',
    });
  });

  it('rejects a documentation request that cannot run', () => {
    const rejected =
      (options, env = 'development') =>
      () =>
        docsPlanFactory(options, env);
    expect(rejected({ docs: 'all' })).to.throw("--docs 'all': expected one of auto, skip, build, watch");
    expect(rejected({ docs: 'watch' }, 'production')).to.throw(
      '--docs watch runs in development only, not in production',
    );
    expect(rejected({ docsOnly: true, docs: 'skip' })).to.throw('--docs-only builds the documentation');
    expect(rejected({ ssr: true, docs: 'build' })).to.throw('--ssr rebuilds the SSR views only');
    expect(rejected({ docsOnly: true, buildZip: true })).to.throw('--build-zip builds client assets');
    expect(rejected({ docs: 'watch', iconsBuild: true })).to.throw('--icons-build builds client assets');
    expect(rejected({ docsOnly: true, unzip: 'build/x' })).to.throw('--unzip builds no client');
    expect(rejected({ docs: 'build', syncEnvPort: true })).to.throw('--sync-env-port builds no client');
    expect(docsPlanFactory({ syncEnvPort: true }, 'production').typedoc).to.equal('build');
    expect(rejected({ docsProfile: 'large' })).to.throw("--docs-profile 'large': expected one of heavy, container");
  });

  it('runs TypeDoc in the profile the build names', () => {
    expect(docsPlanFactory({ docs: 'build', docsProfile: 'container' }, 'production').profile).to.equal('container');
  });
});
