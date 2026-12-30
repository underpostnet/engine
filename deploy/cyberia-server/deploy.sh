#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/github-actions-logging.sh"
source "$SCRIPT_DIR/../lib/host.sh"
source "$SCRIPT_DIR/../lib/content-release.sh"
source "$SCRIPT_DIR/../lib/release-sources.sh"
source "$SCRIPT_DIR/../lib/instance-release.sh"

DEPLOY_ID=dd-cyberia
DEPLOY_ENV="${DEPLOY_ENV:-production}"
INSTANCE_ID=mmo-server
# The component this instance family is in a release group.
GROUP_COMPONENT=server
# The approved replica count of the capacity plan. Unset keeps the count of the colour that serves: a run never
# reduces replicas by omission.
REPLICAS="${REPLICAS:-}"
# The source channel of every repository the deploy fetches: production builds from the private channel. The executor
# of the host names it DEPLOY_SOURCE_CHANNEL.
CYBERIA_SOURCE_CHANNEL="${CYBERIA_SOURCE_CHANNEL:-${DEPLOY_SOURCE_CHANNEL:-private}}"
# Production deploys one signed private release; another environment runs the control plane at this commit.
RELEASE_ID="${RELEASE_ID:-}"
CONTROL_PLANE_COMMIT="${CONTROL_PLANE_COMMIT:-}"
# The release group this run belongs to, when the release-group script of the workload runs it.
RELEASE_GROUP="${RELEASE_GROUP:-}"
# The public health of the promoted server.
INSTANCE_HEALTH_URL="${INSTANCE_HEALTH_URL:-https://server.cyberiaonline.com/api/v1/health/ready}"

main() {
    deploy_start "Starting remote deploy"

    if [ "$DEPLOY_ENV" = production ]; then
        prepare_release_host "$ENGINE_ROOT" "$RELEASE_ID"
    else
        prepare_control_plane "$ENGINE_ROOT" "$CONTROL_PLANE_COMMIT" "$DEPLOY_ID"
        # The deployment lock of cyberia-deployment pins the server revision the image builds from.
        sync_release_sources "$CYBERIA_SOURCE_CHANNEL"
    fi

    deploy_step "Engine serves its content release" \
    require_serving_content_release "$(engine_api_origin)/$(engine_api_path)"

    cluster_placement

    [ -z "${UNDERPOST_NODES_WORKLOADS:-}" ] || deploy_step "Wait for target node readiness" \
    cluster_wait_any_node "$UNDERPOST_NODES_WORKLOADS"

    deploy_step "Wait for ingress rollout" \
    cluster_kubectl rollout status deployment/underpost-ingress -n "$UNDERPOST_NAMESPACE_PLATFORM" --timeout=5m

    deploy_step "Wait for gateway rollout" \
    cluster_kubectl rollout status deployment/underpost-gateway -n "$UNDERPOST_NAMESPACE_PLATFORM" --timeout=5m

    deploy_instance_family
}

main "$@"
