#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/github-actions-logging.sh"
source "$SCRIPT_DIR/../lib/host.sh"
source "$SCRIPT_DIR/../lib/content-release.sh"

DEPLOY_ID=dd-cyberia
DEPLOY_ENV="${DEPLOY_ENV:-production}"

# Operator entry point for the live content release: status, validate <id>, live-changes,
# promote <id> [--discard-live-changes <active-id> --discard-reason <why>], rollback, retire, prune [--keep n].
# Each runs in a Release Job with the engine this host deploys. Nothing here drops a served database.
main() {
    if [ $# -eq 0 ]; then
        echo "usage: $0 <status | validate <id> | live-changes | promote <id> [--discard-live-changes <active-id> --discard-reason <why>] | rollback | retire | prune [--keep n]>" >&2
        exit 2
    fi
    deploy_start "Content release $*"
    local image
    image="$(live_image)"
    deploy_step "Project data-release credentials" apply_release_secret
    local verb="$1"
    shift
    # Each verb is a literal word, so the deployment inventory resolves every command this script runs.
    case "$verb" in
        status) release_verb status content_release_job content-release-status "$image" status "$@" ;;
        validate) release_verb validate content_release_job content-release-validate "$image" validate "$@" ;;
        live-changes) release_verb live-changes content_release_job content-release-live-changes "$image" live-changes "$@" ;;
        promote) release_verb promote content_release_job content-release-promote "$image" promote "$@" ;;
        rollback) release_verb rollback content_release_job content-release-rollback "$image" rollback "$@" ;;
        retire) release_verb retire content_release_job content-release-retire "$image" retire "$@" ;;
        prune) release_verb prune content_release_job content-release-prune "$image" prune "$@" ;;
        *)
            echo "unknown content release command: $verb" >&2
            exit 2
            ;;
    esac
}

# The output of the release command is the answer: it streams, never redrawn or folded.
#
# Usage: release_verb <verb> <command...>
release_verb() {
    local verb="$1"
    shift
    RUN_QUIET_DEBUG=1 deploy_step "cyberia content release $verb" "$@"
}

main "$@"
