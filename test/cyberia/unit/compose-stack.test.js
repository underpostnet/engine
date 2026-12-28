import { describe, it, expect, vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';

// Ports run from PORT+1 in declaration order: portal 4001, docs 4002 and its peer 4003, www 4004.
const CONF_SERVER = {
  'portal.test': { '/': { apis: ['cyberia-instance'] } },
  'docs.test': { '/': { apis: [], peer: true } },
  'www.portal.test': { '/': {} },
};
const BASE_PORTS = { development: 4000, production: 3000 };
const CONF_INSTANCES = [
  { runtime: 'cyberia-server', host: 'server.test', fromDebugPort: 8083 },
  { runtime: 'cyberia-client', host: 'play.test', fromDebugPort: 8082 },
];

vi.mock(import('@underpostnet/runtime/config'), async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfServerJson: vi.fn(() => CONF_SERVER),
  readConfInstances: vi.fn(() => CONF_INSTANCES),
}));

vi.mock(import('@underpostnet/runtime/http'), async (importOriginal) => {
  const http = await importOriginal();
  return {
    ...http,
    deployHostPortsFactory: vi.fn((deployId, env) => http.hostPortsFactory(CONF_SERVER, BASE_PORTS[env] + 1)),
  };
});

const { composeStacks, cyberiaComposeStack, stackAddresses } =
  await import('../../../src/projects/cyberia/compose-stack.js');
const { RELEASE_CONTENT } = await import('../../../src/projects/cyberia/content/release-content.js');
const { deployHostPortsFactory } = await import('@underpostnet/runtime/http');

const [MAIN, WORLD] = RELEASE_CONTENT.instances;
const SLUG = WORLD.path.slice(1);

const generate = (env = 'development') => {
  const compose = cyberiaComposeStack({ deployId: 'dd-fixture', env });
  return { compose, services: compose.services };
};

describe('the dd-cyberia compose stack', () => {
  it('is the stack its docker-compose id names', () => {
    expect(composeStacks.cyberia).toBe(cyberiaComposeStack);
  });

  it('runs one game server per release instance', () => {
    const { services } = generate();
    const server = services[`cyberia-server-${SLUG}`];
    expect(services['cyberia-server-runtime'].environment).toMatchObject({
      INSTANCE_CODE: MAIN.instanceCode,
      CYBERIA_BASE_PATH: '/',
    });
    expect(server.environment).toMatchObject({
      INSTANCE_CODE: WORLD.instanceCode,
      CYBERIA_BASE_PATH: WORLD.path,
      CYBERIA_PUBLIC_URL: `http://localhost:8093${WORLD.path}`,
      CYBERIA_DATA_SERVER_URL: 'http://localhost:4001',
    });
    expect(server.container_name).toBe(`dd-fixture-server-${SLUG}`);
    expect(server.healthcheck.test[1]).toContain(`:8093${WORLD.path}/api/v1/health/ready`);
  });

  it('gives a hot reload the same server address in the engine container and in a browser', () => {
    const { services } = generate();
    const servers = [services['cyberia-server-runtime'], services[`cyberia-server-${SLUG}`]];
    for (const [server, port] of [
      [servers[0], '8083'],
      [servers[1], '8093'],
    ]) {
      expect(server.network_mode).toBe('service:engine-cyberia-runtime');
      expect(server).not.toHaveProperty('networks');
      expect(server).not.toHaveProperty('ports');
      expect(server.environment.SERVER_PORT).toBe(port);
      expect(new URL(server.environment.CYBERIA_PUBLIC_URL).port).toBe(port);
      expect(services['engine-cyberia-runtime'].ports).toContain(`127.0.0.1:${port}:${port}`);
    }
    // One network has one control port: the root world keeps it.
    expect(servers[0].environment).not.toHaveProperty('CYBERIA_HOT_RELOAD_GRPC_ADDRESS');
    expect(servers[1].environment.CYBERIA_HOT_RELOAD_GRPC_ADDRESS).toBe('localhost:0');
  });

  it('starts every server after the content import and the universe seed', () => {
    const { services } = generate();
    const completed = { condition: 'service_completed_successfully' };
    for (const server of ['cyberia-server-runtime', `cyberia-server-${SLUG}`])
      expect(services[server].depends_on['engine-cyberia-universe']).toEqual(completed);
    // A development bootstrap, no release: the ordered artifact import into the workspace, then the universe.
    const steps = {
      'engine-cyberia-content': [
        ['content', 'workspace', 'import', '--docker-stack'],
        { 'engine-cyberia-runtime': { condition: 'service_healthy' } },
      ],
      'engine-cyberia-universe': [['run-workflow', 'seed-universe'], { 'engine-cyberia-content': completed }],
    };
    for (const [name, [args, dependsOn]] of Object.entries(steps)) {
      const step = services[name];
      expect(step.image, name).toBe(services['engine-cyberia-runtime'].image);
      expect(step.network_mode, name).toBe('service:engine-cyberia-runtime');
      expect(step.command, name).toEqual(['node', 'bin/cyberia', ...args]);
      expect(step.depends_on, name).toEqual(dependsOn);
      expect(step.environment, name).toEqual(services['engine-cyberia-runtime'].environment);
      expect(step.restart, name).toBe('no');
    }
    expect(services['engine-cyberia-runtime'].command).toBeUndefined();
  });

  it('publishes every engine port as one block and probes the data-plane host', () => {
    const { services } = generate();
    const engine = services['engine-cyberia-runtime'];
    expect(engine.ports[0]).toBe('127.0.0.1:4001-4004:4001-4004');
    expect(engine.expose).toEqual(['4001-4004', '50051']);
    expect(engine.healthcheck.test[1]).toContain('/dev/tcp/127.0.0.1/4001');
  });

  it('starts the engine ports at the base port of the deploy env of the stack', () => {
    const { services } = generate('production');
    expect(deployHostPortsFactory).toHaveBeenLastCalledWith('dd-fixture', 'production');
    expect(services['engine-cyberia-runtime'].ports[0]).toBe('127.0.0.1:3001-3004:3001-3004');
  });

  it('serves every world from one client, which reads the data plane and each server on localhost', () => {
    const { services } = generate();
    const clients = Object.keys(services).filter((name) => name.startsWith('cyberia-client'));
    expect(clients).toEqual(['cyberia-client']);
    const client = services['cyberia-client'];
    expect(client.ports).toEqual(['127.0.0.1:8082:8081']);
    expect(client.environment.CYBERIA_DATA_SERVER_URL).toBe('http://localhost:4001');
    expect(JSON.parse(client.environment.CYBERIA_WORLDS)).toEqual({
      [MAIN.path]: 'ws://localhost:8083',
      [WORLD.path]: 'ws://localhost:8093',
    });
    expect(client).not.toHaveProperty('depends_on');
  });

  it.each(['development', 'production'])('uses no gateway, alias or public interface in %s', (env) => {
    const { compose, services } = generate(env);
    expect(services).not.toHaveProperty('proxy');
    expect(JSON.stringify(compose)).not.toMatch(/nginx|extra_hosts|"hostname"|"aliases"|\.test\b/);
    const published = Object.values(services).flatMap(({ ports = [] }) => ports);
    for (const port of published) expect(port).toMatch(/^127\.0\.0\.1:/);
    // Compose interpolates `${NAME:-port}`: the default is the port this host opens.
    const hostPorts = published.map((port) => port.replace(/\$\{\w+:-(\d+)\}/g, '$1').split(':')[1]);
    expect(new Set(hostPorts).size).toBe(hostPorts.length);
    expect(hostPorts).not.toEqual(expect.arrayContaining(['80']));
  });

  it('names every address as localhost and a port', () => {
    expect(stackAddresses('dd-fixture')).toEqual({
      hosts: {
        'portal.test': 'http://localhost:4001',
        'docs.test': 'http://localhost:4002',
        'www.portal.test': 'http://localhost:4004',
      },
      dataPlane: 'portal.test',
      client: 'http://localhost:8082',
      worlds: [
        { ...MAIN, server: 'http://localhost:8083' },
        { ...WORLD, server: `http://localhost:8093${WORLD.path}` },
      ].map(({ path, instanceCode, server }) => ({ path, instanceCode, server })),
    });
  });

  it('defaults to the dev images in development and to the release images in production', () => {
    const dev = generate().services;
    expect(dev['engine-cyberia-runtime'].image).toBe(
      `\${ENGINE_CYBERIA_IMAGE:-underpost/engine-cyberia-dev}:\${ENGINE_CYBERIA_TAG:-${Underpost.version}}`,
    );
    const prod = generate('production').services;
    expect(prod['cyberia-client'].image).toBe(
      `\${CYBERIA_CLIENT_IMAGE:-underpost/cyberia-client}:\${CYBERIA_CLIENT_TAG:-${Underpost.version}}`,
    );
    expect(prod['engine-cyberia-runtime'].environment.NODE_ENV).toBe('${NODE_ENV:-production}');
    expect(prod['cyberia-server-runtime'].environment.APP_ENV).toBe('${CYBERIA_SERVER_APP_ENV:-production}');
  });

  it('refuses a conf whose domains serve no Cyberia data plane', () => {
    const portal = CONF_SERVER['portal.test'];
    CONF_SERVER['portal.test'] = { '/': { apis: [] } };
    try {
      expect(() => generate()).toThrow('no domain serves the cyberia-instance API');
    } finally {
      CONF_SERVER['portal.test'] = portal;
    }
  });
});
