#!/bin/bash
set -euo pipefail
# The state stream of a generic deployment.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../state.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"

main() {
    stream_state "$ENGINE_ROOT" "$DEPLOY_ID"
}

main "$@"
