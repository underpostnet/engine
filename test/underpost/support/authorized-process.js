// Gives a test process the context the CLI hook enters after it decides an invocation: the protected use cases of the
// public API then run in this process.

import { enterAuthorization } from '../../../packages/underpost-cli/src/server/auth/use-case-guard.js';

/** Enters a decided context for this test process. */
export const authorizeTestProcess = (path = 'test') =>
  enterAuthorization({ path, actor: { kind: 'authority', principalId: 'authority' }, decisions: [] });
