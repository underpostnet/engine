/**
 * The source policy of the private channel: a private release reads only the private repositories its plan names.
 * The class of a remote comes from its normalized URL, never from a label: `private` (a repository of the release on
 * an allowed host), `public` (a name the naming authority gives the public channel), `unknown` (anything else). Only
 * `private` passes; every other class fails closed. Reports name the checkout, the remote and the URL class, never a
 * credential.
 * @module packages/underpost-cli/src/server/release/source-policy.js
 * @namespace SourcePolicy
 */

import nodePath from 'node:path';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { safeRunGit } from '@underpostnet/runtime/git';
import { parseRepositoryName } from '@underpostnet/runtime/repository';

/** The hosts a private source is read from. A host alias is unknown: it fails closed. */
const PRIVATE_SOURCE_HOSTS = Object.freeze(['github.com']);

/** The repository roles of the private channel. */
const PRIVATE_ROLES = Object.freeze(['private-source-channel', 'workload-config', 'control-plane-source']);

const SLUG_PATH = /^\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/**
 * The parts of a remote URL: its form (`https`, `ssh`, `scp`, `git`, `http`, `path`), host, owner and name.
 * @param {string} url
 * @returns {{form: string, host: string, owner: string, name: string, slug: string}|null} `null` when it is no URL.
 * @memberof SourcePolicy
 */
const normalizeRemote = (url) => {
  const value = `${url ?? ''}`.trim();
  if (!value) return null;
  const scp = /^(?:[^@\s/:]+@)?([^:\s/]+):(?!\/)(.+)$/.exec(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    const form = parsed.protocol.slice(0, -1).toLowerCase();
    if (form === 'file') return { form: 'path', host: '', owner: '', name: '', slug: '' };
    const match = SLUG_PATH.exec(decodeURIComponent(parsed.pathname));
    if (!match) return { form, host: parsed.hostname.toLowerCase(), owner: '', name: '', slug: '' };
    return {
      form,
      host: parsed.hostname.toLowerCase(),
      owner: match[1],
      name: match[2],
      slug: `${match[1]}/${match[2]}`.toLowerCase(),
    };
  }
  if (scp && !nodePath.isAbsolute(value)) {
    const match = SLUG_PATH.exec(scp[2]);
    if (!match) return { form: 'scp', host: scp[1].toLowerCase(), owner: '', name: '', slug: '' };
    return {
      form: 'scp',
      host: scp[1].toLowerCase(),
      owner: match[1],
      name: match[2],
      slug: `${match[1]}/${match[2]}`.toLowerCase(),
    };
  }
  return { form: 'path', host: '', owner: '', name: '', slug: '' };
};

/** Whether a name is one the naming authority gives the private channel. */
const privateName = (name) => {
  try {
    return PRIVATE_ROLES.includes(parseRepositoryName(name).role);
  } catch {
    return false;
  }
};

/**
 * The class of a remote against the repositories of a release.
 * @param {string} url
 * @param {{repositories: string[], sites?: string[], hosts?: string[]}} policy - `repositories`: the `owner/name` slugs
 *   the plan names. `sites`: those of them a route serves, which keep their own name: their live visibility is checked.
 * @returns {{class: 'private'|'public'|'unknown', repository: string, url: string, reason: string}}
 * @memberof SourcePolicy
 */
const classifyRemote = (url, { repositories, sites = [], hosts = PRIVATE_SOURCE_HOSTS }) => {
  const label = redactSensitiveText(`${url ?? ''}`.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1'));
  const remote = normalizeRemote(url);
  const result = (cls, reason) => ({ class: cls, repository: remote?.slug ?? '', url: label, reason });
  if (!remote) return result('unknown', 'no URL');
  if (remote.form === 'path') return result('unknown', 'a local path is no private source');
  if (!['https', 'ssh', 'scp'].includes(remote.form)) return result('unknown', `the ${remote.form} form is refused`);
  if (!hosts.includes(remote.host)) return result('unknown', `${remote.host} is no allowed host`);
  if (!remote.slug) return result('unknown', 'no owner/name path');
  const names = (slugs) => slugs.map((slug) => `${slug}`.toLowerCase()).includes(remote.slug);
  if (!privateName(remote.name) && !names(sites)) return result('public', `${remote.name} is a public-channel name`);
  if (!names(repositories)) return result('unknown', `${remote.slug} is no repository of this release`);
  return result('private', '');
};

/**
 * Throws unless a URL is a private repository of the release.
 * @param {string} url
 * @param {{repositories: string[], sites?: string[], hosts?: string[]}} policy
 * @returns {string} The `owner/name` slug.
 * @memberof SourcePolicy
 */
const assertPrivateRemote = (url, policy) => {
  const found = classifyRemote(url, policy);
  if (found.class !== 'private')
    throw new Error(`The private channel refuses ${found.url} (${found.class}): ${found.reason}`);
  return found.repository;
};

const gitLines = (dir, args) => {
  const { code, stdout } = safeRunGit(dir, args, { allowFailure: true });
  return code === 0 ? `${stdout}`.split('\n').filter(Boolean) : [];
};

/** A relative submodule URL resolved against the remote of its superproject. */
const resolveSubmoduleUrl = (url, base) =>
  /^\.\.?\//.test(url) && base ? `${base.replace(/\/+$/, '').replace(/\.git$/, '')}/../${url}` : url;

/** Collapses `a/b/../c` in the path of a URL. */
const collapse = (url) => {
  let value = url;
  while (/\/[^/]+\/\.\.\//.test(value)) value = value.replace(/\/[^/]+\/\.\.\//, '/');
  return value.replace(/\/\.\//g, '/');
};

/**
 * Every effective remote of a checkout: each fetch and push URL of each remote (`insteadOf` rewrites expanded by Git)
 * and each submodule URL of its `.gitmodules` at the commit, and of its local configuration.
 * @param {string} dir - A checkout.
 * @param {string} [commit] - The commit whose `.gitmodules` counts; HEAD by default.
 * @returns {Array<{remote: string, direction: 'fetch'|'push'|'submodule', url: string}>}
 * @memberof SourcePolicy
 */
const checkoutRemotes = (dir, commit = 'HEAD') => {
  const found = [];
  for (const remote of gitLines(dir, ['remote'])) {
    for (const url of gitLines(dir, ['remote', 'get-url', '--all', remote]))
      found.push({ remote, direction: 'fetch', url });
    for (const url of gitLines(dir, ['remote', 'get-url', '--push', '--all', remote]))
      found.push({ remote, direction: 'push', url });
  }
  const base = found.find(({ remote, direction }) => remote === 'origin' && direction === 'fetch')?.url ?? '';
  const modules = safeRunGit(dir, ['show', `${commit}:.gitmodules`], { allowFailure: true });
  const files = [['--local']];
  if (modules.code === 0) files.unshift(['--blob', `${commit}:.gitmodules`]);
  for (const source of files)
    for (const line of gitLines(dir, ['config', ...source, '--get-regexp', '^submodule\\..*\\.url$'])) {
      const [key, ...rest] = line.split(' ');
      found.push({
        remote: key.replace(/^submodule\./, '').replace(/\.url$/, ''),
        direction: 'submodule',
        url: collapse(resolveSubmoduleUrl(rest.join(' '), base)),
      });
    }
  return found;
};

/**
 * What the source policy refuses in the checkouts of a release: every remote that is not a private repository of the
 * release, and a checkout with no remote that is not a release workspace.
 * @param {object} params
 * @param {Array<{name: string, dir: string, commit?: string, workspace?: boolean}>} params.checkouts - `workspace`: a
 *   checkout the release acquired itself, which may hold no remote.
 * @param {string[]} params.repositories
 * @param {string[]} [params.hosts]
 * @returns {Array<{checkout: string, remote: string, direction: string, url: string, class: string, reason: string}>}
 * @memberof SourcePolicy
 */
const sourceRemoteProblems = ({ checkouts, repositories, hosts }) =>
  checkouts.flatMap(({ name, dir, commit, workspace = false }) => {
    const remotes = checkoutRemotes(dir, commit);
    if (!remotes.some(({ direction }) => direction === 'fetch') && !workspace)
      return [
        {
          checkout: name,
          remote: '',
          direction: 'fetch',
          url: '',
          class: 'unknown',
          reason: 'the checkout has no remote',
        },
      ];
    return remotes.flatMap(({ remote, direction, url }) => {
      const { class: cls, url: label, reason } = classifyRemote(url, { repositories, hosts });
      return cls === 'private' ? [] : [{ checkout: name, remote, direction, url: label, class: cls, reason }];
    });
  });

export {
  PRIVATE_ROLES,
  PRIVATE_SOURCE_HOSTS,
  assertPrivateRemote,
  checkoutRemotes,
  classifyRemote,
  normalizeRemote,
  sourceRemoteProblems,
};
