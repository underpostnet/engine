'use strict';

/**
 * A CD workflow of one deployment target, as the text of its file.
 * @module test/underpost/support/cd-workflow.js
 */

import { dump } from 'js-yaml';

/**
 * @param {{deployIds?: string[], permissions?: object|null, jobs?: object}} [declaration] - `permissions: null` leaves
 *   the workflow with none.
 * @returns {string} The YAML of the workflow.
 */
const cdWorkflow = ({ deployIds = ['dd-core'], permissions = {}, jobs = {} } = {}) =>
  dump({
    on: {
      workflow_dispatch: {
        inputs: {
          deploy_id: { required: true, type: 'choice', options: deployIds },
          release_branch: { required: false, default: 'main', type: 'string' },
        },
      },
    },
    ...(permissions === null ? {} : { permissions }),
    jobs,
  });

export { cdWorkflow };
