/**
 * Dynamic DNS: when the public address of this host changes, it updates the DNS records the cron
 * configuration of each deployment names, and verifies the change. The `dns` cron job runs it.
 * @module packages/underpost-cli/src/server/network/dns.js
 * @namespace UnderpostDns
 */
import axios from 'axios';
import { isIP } from 'node:net';
import { loggerFactory } from '@underpostnet/runtime/logging';
import Underpost from '../../index.js';
import { readConfJson } from '@underpostnet/runtime/config';
import { Ip } from './ip.js';

const logger = loggerFactory(import.meta);

/**
 * Dynamic DNS operations, as static methods.
 * @class Dns
 * @memberof UnderpostDns
 */
class Dns {
  /**
   * Performs the dynamic DNS update logic.
   * It checks if the public IP has changed and, if so, updates the configured DNS records.
   * @async
   * @static
   * @memberof UnderpostDns
   * @param {string} deployList Comma-separated string of deployment IDs to process.
   * @returns {Promise<void>}
   */
  static async callback(deployList) {
    const isOnline = await Ip.isInternetConnection();

    if (!isOnline) return;

    let testIp;

    try {
      testIp = await Ip.getPublicIp();
    } catch (error) {
      logger.error(error, { testIp, stack: error.stack });
    }
    if (!testIp) return logger.warn('The public address is unavailable; no DNS record changes');

    const currentIp = Underpost.host.store.get('ip');

    if (testIp && isIP(`${testIp}`) && currentIp !== testIp) {
      logger.info(`New IP detected`, testIp);
      Underpost.host.store.set('monitor-input', 'pause');

      for (const _deployId of deployList.split(',')) {
        const deployId = _deployId.trim();

        let confCronData;
        try {
          confCronData = readConfJson(deployId, 'cron', { resolve: true });
        } catch (error) {
          logger.warn(`Cron config file not found for deployId: ${deployId}`, { message: error.message });
          continue;
        }

        if (!confCronData.records) {
          logger.warn(`'records' field missing in cron config for deployId: ${deployId}`);
          continue;
        }

        // Iterate through DNS record types (A, AAAA, etc.)
        for (const recordType of Object.keys(confCronData.records)) {
          switch (recordType) {
            case 'A':
              // Process A records for IPv4 update
              for (const dnsProvider of confCronData.records[recordType]) {
                if (typeof Dns.services.updateIp[dnsProvider.dns] === 'function')
                  await Dns.services.updateIp[dnsProvider.dns]({ ...dnsProvider, ip: testIp });
              }
              break;

            // Add other record types (e.g., AAAA) here if needed
            default:
              break;
          }
        }

        // Verify the IP update externally
        try {
          const ipUrlTest = `https://${process.env.DEFAULT_DEPLOY_HOST}`;
          const response = await axios.get(ipUrlTest);
          const verifyIp = response.request.socket.remoteAddress;
          logger.info(ipUrlTest + ' verify ip', verifyIp);
          if (verifyIp === testIp) {
            logger.info('IP updated successfully and verified', testIp);
            Underpost.host.store.set('ip', testIp);
            Underpost.host.store.delete('monitor-input');
          } else {
            logger.error('IP not updated or verification failed', { expected: testIp, received: verifyIp });
          }
        } catch (error) {
          logger.error('Error during IP update verification step', {
            error: error.message,
            stack: error.stack,
            testIp,
          });
        }
      }
    }
  }

  /**
   * Internal collection of external DNS service update functions.
   * @static
   * @memberof UnderpostDns
   * @property {object} updateIp - Functions keyed by DNS provider name to update A/AAAA records.
   */
  static services = {
    updateIp: {
      /**
       * Updates the IP address for a dondominio.com DNS record.
       * @memberof UnderpostDns
       * @param {object} options
       * @param {string} options.user - The dondominio DDNS username.
       * @param {string} options.api_key - The dondominio DDNS password/API key.
       * @param {string} options.host - The hostname to update.
       * @param {string} options.dns - The name of the DNS provider ('dondominio').
       * @param {string} options.ip - The new IPv4 address to set.
       * @returns {Promise<boolean>} True on success, false on failure.
       */
      dondominio: (options) => {
        const { user, api_key, host, dns, ip } = options;

        // Validate that required credentials are present before making any request
        if (!user || !api_key) {
          logger.error(
            `${dns} update aborted: missing credentials. ` +
              `Ensure DDNS_USER and DDNS_API_KEY environment variables are set ` +
              `or provide 'user' and 'api_key' in cron records configuration.`,
            { host, hasUser: !!user, hasApiKey: !!api_key },
          );
          return Promise.resolve(false);
        }

        if (!host) {
          logger.error(`${dns} update aborted: missing host. Set DDNS_HOST or provide 'host' in cron records.`);
          return Promise.resolve(false);
        }

        const url = `https://dondns.dondominio.com/json/?user=${user}&password=${api_key}&host=${host}&ip=${ip}`;
        // Log the update attempt without exposing the full URL containing credentials
        logger.info(`${dns} update ip request`, { host, ip });

        // Prevent live IP update in non-production environments
        if (process.env.NODE_ENV !== 'production') {
          logger.warn('Skipping dondominio update in non-production environment.');
          return Promise.resolve(false);
        }

        return new Promise((resolve) => {
          axios
            .get(url)
            .then((response) => {
              logger.info(`${dns} update ip success`, response.data);
              return resolve(true);
            })
            .catch((error) => {
              // Only log the error message — the full error object contains the request URL with credentials
              logger.error(`${dns} update ip error`, { message: error.message, host, ip });
              return resolve(false);
            });
        });
      },
      // Add other DNS provider update functions here
    },
  };
}

/**
 * The DNS domain, as `Underpost.dns`.
 * @class UnderpostDns
 * @memberof UnderpostDns
 */
class UnderpostDns {
  static API = Dns;
}

export default UnderpostDns;

export { Dns, UnderpostDns };
