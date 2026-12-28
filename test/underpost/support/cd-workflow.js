'use strict';

/**
 * A CD workflow of one deployment target, as the text of its file.
 * @module test/underpost/support/cd-workflow.js
 */

import { dump } from 'js-yaml';

const choice = (options) => ({ required: true, type: 'choice', options });

/**
 * @param {{deployIds?: string[], confIds?: string[], operations?: string[], permissions?: object|null,
 *   jobs?: object}} [declaration] - `permissions: null` leaves the workflow with none.
 * @returns {string} The YAML of the workflow.
 */
const cdWorkflow = ({
  deployIds = ['dd-core'],
  confIds = ['engine-core'],
  operations = ['deploy', 'sync-and-deploy', 'init'],
  permissions = {},
  jobs = {},
} = {}) =>
  dump({
    on: {
      workflow_dispatch: {
        inputs: {
          deploy_id: choice(deployIds),
          deploy_conf_id: choice(confIds),
          deploy_operation: choice(operations),
          deployment_id: { required: false, default: '', type: 'string' },
        },
      },
    },
    ...(permissions === null ? {} : { permissions }),
    jobs,
  });

export { cdWorkflow };
