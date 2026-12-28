import { describe, it, expect } from 'vitest';
import fs from 'fs-extra';
import { DOCS_VIEWS, docsDocumentsFactory } from '../../../packages/underpost-cli/src/server/build/docs.js';
import { documentationHref } from '../../../src/client/components/core/CommonJs.js';
import { buildDocsReferences } from '@underpostnet/pwa-builder/docs';
// The Builder runs with the services of the CLI.
import '../../../packages/underpost-cli/src/server/build/pwa-builder.js';

// A domain's landing is its white paper. The client declares the domain, the build publishes the
// paper, and the shell names it: this pins the three to each other.
const CONF_CLIENT = './engine-private/conf/dd-cyberia/conf.client.json';
const present = fs.existsSync(CONF_CLIENT);
const conf = () => fs.readJsonSync(CONF_CLIENT);
/** Every client of every private deploy conf, by id. */
const clients = () =>
  Object.assign(
    {},
    ...fs
      .readdirSync('./engine-private/conf')
      .map((deployId) => `./engine-private/conf/${deployId}/conf.client.json`)
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readJsonSync(file)),
  );

/** client → the shell that renders its landing. */
const LANDINGS = {
  cryptokoyn: 'src/client/components/cryptokoyn/AppShellCryptokoyn.js',
  itemledger: 'src/client/components/itemledger/AppShellItemledger.js',
  objectlayer: 'src/client/components/objectlayer/AppShellObjectlayer.js',
};

/** The domains the documents of a client carry. */
const domainsOf = (docs) => [...new Set(docsDocumentsFactory(docs).map((document) => document.domain))];

const landingOf = (shell) =>
  fs.readFileSync(shell, 'utf8').match(/MainBodyDocument\.instance\(\{ path: '([^']+)' \}\)/)?.[1];

describe.skipIf(!present)('a domain landing', () => {
  it('names the white paper of a domain its client publishes', () => {
    for (const [client, shell] of Object.entries(LANDINGS)) {
      const landing = landingOf(shell);
      expect(landing, client).toMatch(/^[a-z-]+\/explanation\/white-paper$/);
      const published = docsDocumentsFactory(conf()[client].docs).map(
        (document) => `${document.domain}/${document.category}/${document.slug}`,
      );
      expect(published, client).toContain(landing);
    }
  });

  it('publishes whole domains, each from its own directory, and names other domains by application root', () => {
    for (const [client, { docs }] of Object.entries(clients())) {
      for (const reference of docs?.references ?? [])
        expect(reference, client).toMatch(/^\.\/src\/client\/public\/docs\/[a-z-]+$/);
      for (const root of Object.values(docs?.integrations ?? {})) expect(root, client).toMatch(/^https:\/\/\S+\/$/);
    }
  });

  it('gives every documentation view a client that publishes its domains and routes /docs', () => {
    for (const client of Object.keys(DOCS_VIEWS)) {
      const entry = clients()[client];
      expect(entry, client).toBeTruthy();
      expect(domainsOf(entry.docs), client).toEqual(expect.arrayContaining([...DOCS_VIEWS[client]]));
      expect(
        entry.views.some((view) => view.path === '/docs'),
        client,
      ).toBe(true);
      for (const component of ['Docs', 'Documentation', 'Markdown'])
        expect(entry.components.core, `${client} ${component}`).toContain(component);
    }
  });

  it('ships the landing, the documentation view, the renderer and the parser together', () => {
    for (const client of Object.keys(LANDINGS)) {
      const { components, dists } = conf()[client];
      for (const component of ['MainBodyDocument', 'Documentation', 'Markdown'])
        expect(components.core, `${client} ${component}`).toContain(component);
      expect(
        dists.some((dist) => dist.import_name === 'marked'),
        client,
      ).toBe(true);
    }
  });

  it('gives the parser to every client that renders Markdown', () => {
    for (const [client, entry] of Object.entries(conf())) {
      const core = entry?.components?.core ?? [];
      if (!['Content', 'Panel', 'PanelForm', 'MainBodyDocument', 'Documentation'].some((name) => core.includes(name)))
        continue;
      expect(core, client).toContain('Markdown');
      expect(
        entry.dists.some((dist) => dist.import_name === 'marked'),
        client,
      ).toBe(true);
    }
  });

  it('opens every link of a published document on a host that serves its target', async () => {
    const root = fs.mkdtempSync('/tmp/engine-links-');
    try {
      for (const [client, { docs }] of Object.entries(clients())) {
        if (!docs?.references) continue;
        const destination = `${root}/${client}/docs/`;
        const { navigation } = await buildDocsReferences({
          docs,
          docsDestination: destination,
          proxyPath: '/',
          client,
        });
        const served = navigation.domains.map((domain) => domain.id);
        for (const document of docsDocumentsFactory(docs))
          for (const [, origin, domain] of fs
            .readFileSync(`${destination}${document.url.slice(5)}`, 'utf8')
            .matchAll(/\]\(([^)]*?)docs\?cid=guide&doc=([a-z-]+)\//g))
            expect(
              origin === '/' ? served.includes(domain) : origin === docs.integrations?.[domain],
              `${client} ${document.url} links to ${domain} through "${origin}": add it to docs.integrations`,
            ).toBe(true);
      }
    } finally {
      fs.removeSync(root);
    }
  });

  it('publishes the declared documents, their navigation, and nothing a conf no longer names', async () => {
    const destination = `${fs.mkdtempSync('/tmp/engine-landing-')}/docs/`;
    try {
      const { docs } = conf().underpost;
      fs.outputFileSync(`${destination}object-layer/explanation/stale.md`, '# stale');
      const { navigation } = await buildDocsReferences({
        docs,
        docsDestination: destination,
        proxyPath: '/',
        client: 'underpost',
      });

      const documents = docsDocumentsFactory(docs);
      for (const document of documents) expect(fs.existsSync(`${destination}${document.url.slice(5)}`)).toBe(true);
      expect(fs.existsSync(`${destination}object-layer/explanation/stale.md`)).toBe(false);

      const manifest = fs.readJsonSync(`${destination}manifest.json`);
      expect(manifest).toEqual(navigation);
      expect(manifest.view).toEqual(['ecosystem', 'underpost']);
      expect(manifest.domains.map((domain) => domain.id)).toEqual(['ecosystem', 'underpost']);

      // Published without front matter; a link opens in this view, or in the view that publishes its domain.
      const overview = fs.readFileSync(`${destination}underpost/overview/index.md`, 'utf8');
      expect(overview.startsWith('# ')).toBe(true);
      const landscape = fs.readFileSync(`${destination}ecosystem/architecture/landscape.md`, 'utf8');
      expect(landscape).toContain(
        `](${documentationHref(docs.integrations['object-layer'], 'object-layer/overview/index')})`,
      );
      expect(landscape).not.toMatch(/\]\([^)]*\.md[)#]/);
    } finally {
      fs.removeSync(destination);
    }
  });
});
