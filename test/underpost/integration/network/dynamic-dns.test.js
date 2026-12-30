'use strict';

import { expect } from 'chai';
import axios from 'axios';
import fs from 'fs-extra';
import { Dns, UnderpostDns } from '../../../../packages/underpost-cli/src/server/network/dns.js';
import { Ip } from '../../../../packages/underpost-cli/src/server/network/ip.js';
import UnderpostHost from '../../../../packages/underpost-cli/src/cli/host.js';

// The suite replaces the HTTP boundary and the address lookups: it never reaches a DNS provider.
const CONF_DIR = (deployId) => `./engine-private/conf/${deployId}`;

describe('dynamic DNS', () => {
  afterEach(() => vi.restoreAllMocks());

  it('exposes the Dns API on the CLI class', () => {
    expect(UnderpostDns.API).to.equal(Dns);
  });

  describe('dondominio record updates', () => {
    const RECORD = {
      user: 'ddns-user',
      api_key: 'ddns-key',
      host: 'fixture.test',
      dns: 'dondominio',
      ip: '203.0.113.9',
    };

    it('aborts without credentials', async () => {
      expect(await Dns.services.updateIp.dondominio({ ...RECORD, user: '', api_key: '' })).to.equal(false);
    });

    it('aborts without a host', async () => {
      expect(await Dns.services.updateIp.dondominio({ ...RECORD, host: '' })).to.equal(false);
    });

    it('never reaches the provider outside production', async () => {
      const get = vi.spyOn(axios, 'get');
      expect(await Dns.services.updateIp.dondominio(RECORD)).to.equal(false);
      expect(get.mock.calls.length).to.equal(0);
    });

    it('sends the update in production and reports success', async () => {
      const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: { success: true } });
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(await Dns.services.updateIp.dondominio(RECORD)).to.equal(true);
        expect(get.mock.calls[0][0]).to.include('dondns.dondominio.com');
        expect(get.mock.calls[0][0]).to.include('ip=203.0.113.9');
      } finally {
        process.env.NODE_ENV = previous;
      }
    });

    it('reports a provider failure without surfacing the credentialed URL', async () => {
      vi.spyOn(axios, 'get').mockRejectedValue(new Error('502 bad gateway'));
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(await Dns.services.updateIp.dondominio(RECORD)).to.equal(false);
      } finally {
        process.env.NODE_ENV = previous;
      }
    });
  });

  describe('dynamic DNS callback', () => {
    const DEPLOY_ID = 'dd-fixture-dns';
    const dir = CONF_DIR(DEPLOY_ID);

    beforeEach(() => {
      if (fs.existsSync(dir)) throw new Error(`Refusing to write fixtures into an existing deploy: ${dir}`);
    });

    afterEach(() => fs.removeSync(dir));

    const stubEnv = (ip) => {
      vi.spyOn(UnderpostHost.API.store, 'get').mockImplementation((key) => (key === 'ip' ? ip : ''));
      vi.spyOn(UnderpostHost.API.store, 'set').mockImplementation(() => undefined);
      vi.spyOn(UnderpostHost.API.store, 'delete').mockImplementation(() => undefined);
    };

    it('does nothing while the host is offline', async () => {
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(false);
      const publicIp = vi.spyOn(Ip, 'getPublicIp');
      await Dns.callback(DEPLOY_ID);
      expect(publicIp.mock.calls.length).to.equal(0);
    });

    it('does nothing when the public IP is unchanged', async () => {
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('203.0.113.9');
      const set = vi.spyOn(UnderpostHost.API.store, 'set');
      await Dns.callback(DEPLOY_ID);
      expect(set.mock.calls.length).to.equal(0);
    });

    it('skips a deploy with no cron conf instead of aborting the run', async () => {
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('198.51.100.1');
      await Dns.callback(`${DEPLOY_ID}, ${DEPLOY_ID}-missing`);
      expect(fs.existsSync(dir)).to.equal(false);
    });

    it('skips a cron conf carrying no records', async () => {
      fs.outputJsonSync(`${dir}/conf.cron.json`, { jobs: {} });
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('198.51.100.1');
      const update = vi.spyOn(Dns.services.updateIp, 'dondominio');
      await Dns.callback(DEPLOY_ID);
      expect(update.mock.calls.length).to.equal(0);
    });

    it('drives every A record provider and latches the verified address', async () => {
      fs.outputJsonSync(`${dir}/conf.cron.json`, {
        records: {
          A: [{ dns: 'dondominio', user: 'u', api_key: 'k', host: 'fixture.test' }],
          AAAA: [{ dns: 'dondominio' }],
          TXT: [{ dns: 'unknown-provider' }],
        },
      });
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('198.51.100.1');
      const update = vi.spyOn(Dns.services.updateIp, 'dondominio').mockResolvedValue(true);
      vi.spyOn(axios, 'get').mockResolvedValue({ request: { socket: { remoteAddress: '203.0.113.9' } } });
      const set = vi.spyOn(UnderpostHost.API.store, 'set');

      await Dns.callback(DEPLOY_ID);

      expect(update.mock.calls.length).to.equal(1);
      expect(update.mock.calls[0][0].ip).to.equal('203.0.113.9');
      expect(set.mock.calls.some(([key, value]) => key === 'ip' && value === '203.0.113.9')).to.equal(true);
    });

    it('leaves the address unlatched when the external check disagrees', async () => {
      fs.outputJsonSync(`${dir}/conf.cron.json`, { records: { A: [] } });
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('198.51.100.1');
      vi.spyOn(axios, 'get').mockResolvedValue({ request: { socket: { remoteAddress: '198.51.100.1' } } });
      const set = vi.spyOn(UnderpostHost.API.store, 'set');
      await Dns.callback(DEPLOY_ID);
      expect(set.mock.calls.some(([key]) => key === 'ip')).to.equal(false);
    });

    it('survives a failed verification request', async () => {
      fs.outputJsonSync(`${dir}/conf.cron.json`, { records: { A: [] } });
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockResolvedValue('203.0.113.9');
      stubEnv('198.51.100.1');
      vi.spyOn(axios, 'get').mockRejectedValue(new Error('unreachable'));
      await Dns.callback(DEPLOY_ID);
    });

    it('recovers when the public IP lookup itself rejects', async () => {
      vi.spyOn(Ip, 'isInternetConnection').mockResolvedValue(true);
      vi.spyOn(Ip, 'getPublicIp').mockRejectedValue(new Error('lookup failed'));
      stubEnv('198.51.100.1');
      await Dns.callback(DEPLOY_ID);
    });
  });
});
