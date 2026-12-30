'use strict';

import { expect } from 'chai';
import { githubEnvLines } from '../../../packages/underpost-cli/src/server/github/workflow-env.js';
import { parseGithubEnv } from '../support/github-env.js';

describe('workflow environment file', () => {
  const fixed = () => 'EOF_fixed';

  it('writes one line for a one-line value and a delimited block for a multi-line one', () => {
    const lines = githubEnvLines({ ONE: 'a = b <<c', MANY: 'first\nsecond' }, fixed);
    expect(lines).to.equal('ONE=a = b <<c\nMANY<<EOF_fixed\nfirst\nsecond\nEOF_fixed\n');
    expect(parseGithubEnv(lines)).to.deep.equal({ ONE: 'a = b <<c', MANY: 'first\nsecond' });
  });

  it('keeps shell syntax, Unicode and lines that look like a delimiter as data', () => {
    const value = '$(touch pwned) `id` ${HOME}\nØresund ✓ 日本\nEOF_other\nNAME=injected';
    const lines = githubEnvLines({ CHANGE_MESSAGE: value, EMPTY: '' });
    expect(parseGithubEnv(lines)).to.deep.equal({ CHANGE_MESSAGE: value, EMPTY: '' });
  });

  it('refuses a value that holds its delimiter as a line, and a name that is not a variable', () => {
    expect(() => githubEnvLines({ MANY: 'first\nEOF_fixed\nNAME=injected' }, fixed)).to.throw('holds its delimiter');
    expect(() => githubEnvLines({ MANY: 'first\r\nEOF_fixed\r\n' }, fixed)).to.throw('holds its delimiter');
    expect(() => githubEnvLines({ 'BAD NAME': 'x' })).to.throw('not a variable name');
  });
});
