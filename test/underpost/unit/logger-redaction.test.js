'use strict';

import { expect } from 'chai';
import { PassThrough } from 'node:stream';
import winston from 'winston';
import http from 'node:http';
import {
  loggerFormatFactory,
  loggerMiddleware,
  redactSensitiveText,
  serializeLogValue,
} from '../../../src/server/ops/logger.js';

const renderLog = (message, metadata) => {
  const stream = new PassThrough();
  let output = '';
  stream.on('data', (chunk) => {
    output += chunk;
  });
  const logger = winston.createLogger({
    format: loggerFormatFactory('logger-redaction.test.js'),
    transports: [new winston.transports.Stream({ stream })],
  });
  metadata === undefined ? logger.info(message) : logger.info(message, metadata);
  logger.close();
  return output;
};

describe('central logger redaction', () => {
  it('filters a credential a service reports next to its name, with no delimiter between them', () => {
    // Regression: `Invalid api_key 4778…` reached the terminal in full. Every rule matched on a
    // delimiter — `=`, `:`, a flag — and an error message carries none, so the pair went through.
    expect(redactSensitiveText('Invalid api_key 477826957851424')).to.equal('Invalid api_key [REDACTED]');
    expect(redactSensitiveText('Invalid api_secret 8kQvN2mLp0XyZ_abc')).to.equal('Invalid api_secret [REDACTED]');
    expect(redactSensitiveText('CLOUDINARY_API_KEY 477826957851424')).to.equal('CLOUDINARY_API_KEY [REDACTED]');
  });

  it('leaves prose and identifiers that merely follow a sensitive word', () => {
    // The name of a thing is not the thing: redacting the next word of every sentence would cost
    // more legibility than it buys protection, so the value has to be shaped like a credential.
    for (const kept of [
      'token verification failed',
      'password changed successfully',
      'authorization required for this route',
      'api_secret mismatch',
      'Target pod: dd-cyberia-production-blue-5b7c67bb8f-kwhz7 | Pod status: Running',
      'or pass --discard-live-changes v4-0-0-5de3069-a561dbeb --discard-reason <why>',
    ])
      expect(redactSensitiveText(kept), kept).to.equal(kept);
    expect(redactSensitiveText('pass Xk9-mQ2_vL8pZr4')).to.equal('pass [REDACTED]');
  });

  it('reaches a credential that a non-sensitive word precedes', () => {
    // The scan looks ahead rather than consuming: matching `Invalid api_key` as a pair of its own
    // would advance past the real one behind it.
    const rendered = renderLog('cloudinary rejected: Invalid api_key 477826957851424');
    expect(rendered).to.include('[REDACTED]');
    expect(rendered).to.not.include('477826957851424');
  });

  it('filters common secret forms from free-form messages', () => {
    const rawToken = `ghp_${'A'.repeat(30)}`;
    const input = [
      'node bin host set GITHUB_TOKEN positional-secret',
      'GITHUB_TOKEN=environment-secret node bin db',
      'DB_PASS=database-secret',
      'curl --api-key flag-secret',
      'Authorization: Bearer bearer-secret',
      'https://user:url-secret@example.test/repo',
      '?session_id=query-secret&ok=true',
      `raw ${rawToken}`,
      '-----BEGIN PRIVATE KEY-----\nprivate-key-secret\n-----END PRIVATE KEY-----',
    ].join(' && ');
    const output = redactSensitiveText(input);

    for (const secret of [
      'positional-secret',
      'environment-secret',
      'database-secret',
      'flag-secret',
      'bearer-secret',
      'url-secret',
      'query-secret',
      'private-key-secret',
      rawToken,
    ])
      expect(output).to.not.include(secret);
    expect(output).to.include('GITHUB_TOKEN=[REDACTED]');
    expect(output).to.include('https://***@example.test/repo');
  });

  it('filters nested sensitive fields without mutating the source metadata', () => {
    const metadata = {
      githubToken: 'nested-secret',
      auth: { client_secret: 'client-secret', username: 'operator' },
      command: 'node bin host set API_KEY command-secret',
    };
    metadata.self = metadata;
    const output = serializeLogValue(metadata);

    expect(output).to.not.include('nested-secret');
    expect(output).to.not.include('client-secret');
    expect(output).to.not.include('command-secret');
    expect(output).to.include('operator');
    expect(output).to.include('[Circular]');
    expect(metadata.githubToken).to.equal('nested-secret');
  });

  it('applies the filter in the formatter used by every logger transport', () => {
    const output = renderLog('ssh node :: node bin host set GITHUB_TOKEN message-secret', {
      token_secret: 'metadata-secret',
      repository: 'https://user:url-secret@example.test/repo',
    });

    for (const secret of ['message-secret', 'metadata-secret', 'url-secret']) expect(output).to.not.include(secret);
    expect(output).to.include('[REDACTED]');
  });

  it('filters the authorization code and state of an OAuth redirect from a request line', () => {
    const line =
      '127.0.0.1 GET services.cyberiaonline.com/api/v1/google-auth/callback?state=9f2c41d7&code=4/0AeanS0aXyZ&scope=email 302';
    const output = renderLog(line);
    expect(output).to.not.include('9f2c41d7');
    expect(output).to.not.include('4/0AeanS0aXyZ');
    expect(output).to.include('/google-auth/callback?state=[REDACTED]&code=[REDACTED]&scope=email');
  });

  it('leaves ordinary operational context readable', () => {
    expect(redactSensitiveText('ssh operator@example.test :: uptime')).to.equal('ssh operator@example.test :: uptime');
  });

  it('filters Git fetch credentials from plain and escaped URLs', () => {
    const token = 'opaque-git-credential_123';
    for (const command of [
      `GIT_TERMINAL_PROMPT=0 git fetch --force "https://x-access-token:${token}@github.com/o/r" main`,
      `GIT_TERMINAL_PROMPT=0 git fetch --force "https:\\/\\/x-access-token:${token}@github.com\\/o\\/r" main`,
      `GIT_TERMINAL_PROMPT=0 git fetch --force "https\\://x-access-token\\:${token}\\@github.com\\/o\\/r" main`,
      `git fetch x-access-token:${token}@github.com`,
    ]) {
      const output = redactSensitiveText(command);
      expect(output).to.not.include(token);
      expect(output).to.match(/\*\*\*|\[REDACTED\]/);
    }
  });

  it('filters every database password form used by the db workflow', () => {
    for (const command of [
      'mariadb -u root -psecret database',
      'mariadb -u root -p "secret" database',
      'mariadb-dump --user=root --password=secret database',
      'mongosh -u root -p "secret"',
      'mongorestore --username root --password "secret"',
      'MYSQL_PWD=secret mariadb database',
      'mongodb://root:secret@mongo/database',
    ])
      expect(redactSensitiveText(command), command).to.not.include('secret');
  });

  it('filters a password inside a quoted sh -c command, quoted once or twice', () => {
    for (const command of [
      `sudo kubectl exec -n 'ns' -i 'pod' -- sh -c 'mongodump -d app --password "Qv7Lm4" -o /'`,
      `sudo kubectl exec -n 'ns' -i 'pod' -- sh -c 'mongodump -d app --password '\\''Qv7Lm4'\\'' -o /'`,
      `sudo kubectl exec -n 'ns' -i 'pod' -- sh -c 'mariadb -p'\\''Qv7'\\''\\'\\'''\\''Lm4'\\'' app'`,
      `ssh -o BatchMode=yes host -- bash -lc "mongorestore --password Qv7Lm4"`,
      `mariadb -p'Qv7'\\''Lm4' -e 'SELECT 1'`,
    ]) {
      const output = redactSensitiveText(command);
      expect(output, command).to.not.include('Qv7');
      expect(output, command).to.not.include('Lm4');
    }
  });
});

describe('request log middleware', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs one line per finished request from one logger, and reads skip when the response ends', async () => {
    const lines = [];
    const create = vi.spyOn(winston, 'createLogger').mockImplementation(() => ({ http: (line) => lines.push(line) }));
    const middleware = loggerMiddleware({ url: 'file:///x/test.js' }, 'debug', (req) => req.url === '/skip');
    const server = http.createServer((req, res) =>
      middleware(req, res, () => {
        res.setHeader('content-length', '2');
        res.end('ok');
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const path of ['/a?b=1', '/skip', '/a?b=1']) await (await fetch(`${origin}${path}`)).text();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      server.close();
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(lines).to.have.length(2);
    expect(lines[0]).to.match(/^\S+ GET 127\.0\.0\.1:\d+\/a\?b=1 200 2 - \d+\.\d{3} ms$/);
  });
});
