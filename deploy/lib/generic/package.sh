#!/bin/bash
set -euo pipefail
# The package manifest of a generic deployment.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../github-actions-logging.sh"
source "$SCRIPT_DIR/../host.sh"

DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"

main() {
    deploy_start "Syncing $DEPLOY_ID package manifest"

    install_deploy_dependencies "$ENGINE_ROOT" "$DEPLOY_ID"
}

main "$@"
