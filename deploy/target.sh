#!/bin/bash
set -euo pipefail
# One lifecycle operation of one deployment: the script its product owns, else the generic one.
#
# Usage: target.sh <deploy-id> <deploy|init|package|release-group|state|sync-deploy> [arguments]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DEPLOY_ID="${1:-}"
OPERATION="${2:-}"

if [[ ! "$DEPLOY_ID" =~ ^dd-[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
    echo "target.sh: \"$DEPLOY_ID\" is not a deploy id dd-<id>" >&2
    exit 2
fi
case "$OPERATION" in
    deploy | init | package | release-group | state | sync-deploy) ;;
    *)
        echo "target.sh: \"$OPERATION\" is not deploy, init, package, release-group, state or sync-deploy" >&2
        exit 2
        ;;
esac
shift 2

SCRIPT="$SCRIPT_DIR/$DEPLOY_ID/$OPERATION.sh"
[ -f "$SCRIPT" ] || SCRIPT="$SCRIPT_DIR/lib/generic/$OPERATION.sh"
DEPLOY_ID="$DEPLOY_ID" exec bash "$SCRIPT" "$@"
