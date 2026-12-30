/**
 * The egress forwarder of a connected rootless build. The builder runs it in a network namespace with the loopback
 * interface only, which the build joins. It passes each connection to the egress proxy socket of the release process,
 * prints its process id when it listens, and holds no policy. It stops when its standard input closes.
 * Usage: `node egress-forwarder.js <port> <socket>`.
 * @module packages/underpost-cli/src/server/release/egress-forwarder.js
 * @namespace EgressForwarder
 */

import net from 'node:net';

const [port, socket] = process.argv.slice(2);

net
  .createServer((client) => {
    const upstream = net.connect(socket);
    client.pipe(upstream).pipe(client);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  })
  .on('error', (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  })
  .listen(Number(port), '127.0.0.1', () => process.stdout.write(`forwarding ${process.pid}\n`));

process.stdin.on('end', () => process.exit(0)).resume();
