import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { program } from '../../../bin/cyberia.js';
import { commandLineOperation, commandOperation } from '@underpostnet/runtime/catalog';
import cyberiaCatalog from '../../../src/projects/cyberia/catalog-cyberia.js';

// The command tree of the Cyberia CLI is its one registry: one name per command, and the overview of
// the CLI reference lists exactly what it holds.
const bin = new URL('../../../bin/cyberia.js', import.meta.url);
const reference = fs.readFileSync(
  new URL('../../../src/client/public/docs/cyberia/reference/cyberia-cli.md', import.meta.url),
  'utf8',
);
const overview = reference.slice(0, reference.indexOf('\n---\n'));
const listed = [...overview.matchAll(/^\| `([^`]+)` +\|/gm)].map(([, cell]) => cell);
const names = (command) => command.commands.map((child) => child.name()).filter((name) => name !== 'help');
const resolve = (path) =>
  path.reduce((command, name) => command?.commands.find((child) => child.name() === name), program);
const paths = (command, at = []) =>
  command.commands.flatMap((child) => [[...at, child.name()], ...paths(child, [...at, child.name()])]);
const longOptions = (path) => resolve(path).options.map((option) => option.long);

describe('the Cyberia command registry', () => {
  it('lists every root command and every group command in the CLI reference', () => {
    expect(listed.filter((cell) => !cell.includes(' ')).sort()).toEqual(names(program).sort());
    for (const group of ['content', 'instance'])
      expect(listed.filter((cell) => cell.startsWith(`${group} `)).sort()).toEqual(
        names(resolve([group]))
          .map((name) => `${group} ${name}`)
          .sort(),
      );
  });

  it('declares the platform operation of each command with an action, and of no other command', () => {
    const { commands } = cyberiaCatalog.capabilities;
    // A command runs with each value of a mandatory option, and never without it.
    const invocations = (path) => {
      const mandatory = resolve(path).options.filter((option) => option.mandatory);
      if (!mandatory.length) return [{ path, options: {} }];
      return mandatory.flatMap((option) =>
        (option.argChoices ?? ['value']).map((value) => ({ path, options: { [option.attributeName()]: value } })),
      );
    };
    const unresolved = paths(program)
      .filter((path) => resolve(path)._actionHandler)
      .flatMap(invocations)
      .filter(({ path, options }) => !commandOperation(commands, path, options))
      .map(({ path, options }) => [...path, ...Object.values(options)].join(' '));
    expect(unresolved).toEqual([]);
    const stale = Object.keys(commands).filter((declaration) => {
      const path = declaration.split(/ (?=--)/)[0].split(' ');
      const command = resolve(path);
      if (!command) return true;
      const flags = declaration.match(/--[a-z0-9-]+/g) ?? [];
      const known = paths(command, path)
        .map(resolve)
        .concat(command)
        .flatMap((each) => each.options.map((option) => option.long));
      return flags.some((flag) => !known.includes(flag));
    });
    expect(stale).toEqual([]);
  });

  it('classes an import into the Docker stack as an operation of the stack, and any other as a database change', () => {
    const { commands } = cyberiaCatalog.capabilities;
    const operationOf = (line) => commandLineOperation(commands, line.split(' ')).operation;
    for (const line of [
      'content workspace import',
      'content import',
      'content import --saga dawn --rebind',
      'content import --global',
      'instance snapshot dawn --import',
    ]) {
      expect(operationOf(line), line).toBe('db.change');
      expect(operationOf(`${line} --docker-stack`), line).toBe('docker-compose.run');
    }
    for (const path of [
      ['content', 'workspace', 'import'],
      ['content', 'import'],
      ['instance', 'snapshot'],
    ])
      expect(resolve(path).options.find(({ long }) => long === '--docker-stack').conflictsWith, path.join(' ')).toEqual(
        ['envPath', 'mongoHost', 'dev'],
      );
  });

  it('gives each command one name: no alias and no rewritten command line', () => {
    for (const path of paths(program)) expect(resolve(path).aliases(), path.join(' ')).toEqual([]);
    expect(fs.readFileSync(bin, 'utf8')).not.toMatch(/LEGACY_COMMANDS|canonicalArgv/);
  });

  it('lets each command a content lifecycle records take --cycle', () => {
    for (const path of [
      ['content', 'baseline', 'capture'],
      ['content', 'baseline', 'verify'],
      ['content', 'baseline', 'restore'],
      ['content', 'workspace', 'import'],
      ['content', 'workspace', 'drop'],
      ['content', 'workspace', 'reset'],
      ['content', 'source', 'export-live'],
      ['content', 'import'],
      ['content', 'saga', 'sync'],
      ['content', 'release', 'validate'],
      ['release', 'build'],
      ['release', 'lock'],
      ['release', 'publish'],
    ])
      expect(longOptions(path), path.join(' ')).toContain('--cycle');
  });

  it('keeps the read-only commands free of write options', () => {
    for (const path of [
      ['content', 'saga', 'list'],
      ['content', 'saga', 'inspect'],
      ['content', 'saga', 'check'],
      ['content', 'status'],
      ['content', 'lifecycle', 'list'],
      ['content', 'lifecycle', 'doctor'],
      ['content', 'lifecycle', 'plan'],
      ['content', 'lifecycle', 'handoff'],
      ['content', 'lifecycle', 'inspect'],
      ['instance', 'list'],
    ])
      expect(
        longOptions(path).filter((long) => ['--apply', '--rebind', '--drop', '--import', '--confirm'].includes(long)),
        path.join(' '),
      ).toEqual([]);
    expect(longOptions(['content', 'saga', 'sync'])).toContain('--apply');
    expect(longOptions(['content', 'workspace', 'reset'])).toEqual(expect.arrayContaining(['--confirm', '--dry-run']));
  });
});
