/**
 * Reads a `GITHUB_ENV` file as the Actions runner does: `NAME=value`, or `NAME<<DELIMITER` lines up to the delimiter.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export const parseGithubEnv = (text) => {
  const values = {};
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line) continue;
    const equals = line.indexOf('=');
    const heredoc = line.indexOf('<<');
    if (equals >= 0 && (heredoc < 0 || equals < heredoc)) {
      values[line.slice(0, equals)] = line.slice(equals + 1);
      continue;
    }
    const delimiter = line.slice(heredoc + 2);
    const body = [];
    for (index++; lines[index] !== delimiter; index++) {
      if (index >= lines.length) throw new Error(`no closing delimiter for ${line.slice(0, heredoc)}`);
      body.push(lines[index]);
    }
    values[line.slice(0, heredoc)] = body.join('\n');
  }
  return values;
};
