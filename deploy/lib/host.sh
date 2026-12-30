# Host preparation of the deploy scripts. Sourced, never executed directly.
# Requires lib/github-actions-logging.sh for deploy_step.

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$LIB_DIR/config.sh"

# Bash gives an EXIT trap no failure status for a signal: this gives it one, so the trap records the end of the run.
trap 'exit 143' TERM

# The engine source repository of a deploy id on a source channel: `engine-<id>` on public,
# `engine-<id>-private` on private. Pure shell: the repository it names is the one that makes the CLI runnable.
#
# Usage: engine_source_repo <deploy-id> <public|private> [owner]
engine_source_repo() {
    local name="${1#dd-}"
    case "$2" in
        public) printf '%s/engine-%s' "${3:-underpostnet}" "$name" ;;
        private) printf '%s/engine-%s-private' "${3:-underpostnet}" "$name" ;;
        *) echo "unknown source channel '$2': use public or private" >&2; return 1 ;;
    esac
}

# The repository a source channel fetches a product repository from, from the CLI resolver.
# Needs the engine installed.
#
# Usage: source_repository <owner/repo> <public|private> [engine-root]
source_repository() {
    as_root /bin/bash -lc "cd ${3:-$ENGINE_ROOT} && node bin source-release repository $1 --channel $2" | tail -n 1
}

# The placement of ${DEPLOY_ENV:-production} from engine-private/deploy/conf.cluster.json, read once
# from the CLI resolver: UNDERPOST_KUBECONFIG pins its context, UNDERPOST_CLUSTER_ID names the further cluster that
# runs ${DEPLOY_ID}, empty for the one of the environment, UNDERPOST_NAMESPACE_<RESOURCE> names
# the namespace of each resource, for ${DEPLOY_ID} when the script sets it, so a migration that moves
# that deployment alone places it, and UNDERPOST_NODES_<CATEGORY> the nodes of its node group, separated by spaces.
# Call it in the shell that reads the variables, never inside a
# deploy_step. Needs the engine installed.
#
# Usage: cluster_placement
cluster_placement() {
    local placement

    [ -n "${UNDERPOST_NAMESPACE_WORKLOADS:-}" ] && return 0
    placement="$(as_root /bin/bash -lc "cd $ENGINE_ROOT && node bin namespace env --env ${DEPLOY_ENV:-production}${DEPLOY_ID:+ --deploy-id $DEPLOY_ID}" | tail -n 1)" || return 1
    case "$placement" in
        UNDERPOST_KUBECONFIG=*) eval "$placement" ;;
        *) echo "The CLI printed no placement: $placement" >&2; return 1 ;;
    esac
}

# The cluster type flag of the commands that act on ${DEPLOY_ID}: a further cluster of an environment is K3s.
#
# Usage: cluster_flag
cluster_flag() {
    cluster_placement || return 1
    if [ -n "${UNDERPOST_CLUSTER_ID:-}" ]; then printf -- '--k3s'; else printf -- '--kubeadm'; fi
}

# Stops the script when the state of ${DEPLOY_ID} in ${DEPLOY_ENV:-production} does not take the operation: `--init`
# takes an uninitialized target, `--sync` and no flag take an initialized one, `--recover` takes an inconsistent one
# too. A target that is in an operation or gives no answer takes none. Read-only. Needs the engine installed; it runs
# before the first write.
#
# Usage: require_deploy_state [--sync|--init|--recover]
require_deploy_state() {
    deploy_step "Check $DEPLOY_ID deployment state" \
        as_root /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run deploy-state --deploy-id $DEPLOY_ID --env ${DEPLOY_ENV:-production}${1:+ $1}"
}

# The options of `run sync` for ${DEPLOY_ID} in ${DEPLOY_ENV:-production}. REPLICAS names the pods of the colour; without
# it the rollout resolves the count. A production pod runs the image and the command of its deployment. Any other pod
# clones its source and builds it at start.
#
# Usage: rollout_flags
rollout_flags() {
    local env="${DEPLOY_ENV:-production}"
    local flags
    flags="--deploy-id $DEPLOY_ID --env $env $(cluster_flag)" || return 1

    flags="$flags${REPLICAS:+ --replicas $REPLICAS}${DEPLOY_SSH_KEY_PATH:+ --ssh-key-path $DEPLOY_SSH_KEY_PATH}"
    if [ "$env" != production ]; then
        flags="$flags --cmd '$(pod_bootstrap_cmd "$DEPLOY_ID" "$env" "$(engine_source_repo "$DEPLOY_ID" private)"), \
underpost start $DEPLOY_ID $env --build --run --skip-pull-repo-base'"
    fi
    printf '%s' "$flags"
}

# The colour the stable traffic Service routes to: the same selector the engine reads.
live_colour() {
    cluster_placement
    cluster_kubectl get service "${DEPLOY_ID}-${DEPLOY_ENV}-traffic-service" \
        -n "$UNDERPOST_NAMESPACE_WORKLOADS" -o jsonpath='{.spec.selector.app}' 2>/dev/null \
        | sed "s/^${DEPLOY_ID}-${DEPLOY_ENV}-//"
}

# The live colour while it serves: its Service has a ready endpoint. Nothing when no colour serves.
serving_colour() {
    cluster_placement
    local colour
    colour="$(live_colour)"
    [ -n "$colour" ] || return 0
    cluster_kubectl get endpointslice -n "$UNDERPOST_NAMESPACE_WORKLOADS" \
        -l "kubernetes.io/service-name=${DEPLOY_ID}-${DEPLOY_ENV}-${colour}-service" \
        -o jsonpath='{.items[*].endpoints[*].conditions.ready}' 2>/dev/null | grep -qw true && echo "$colour"
}

# Whether the rollout of DEPLOYMENT_ID moved traffic: one that closed before its promotion moved none. A signal ends a
# rollout before it closes its record: the cluster then says where it stopped. The caller defines `deployment`.
moved_traffic() {
    local state
    state="$(deployment show --field state | tail -n 1)"
    case "$state" in
        configured | applied | ready)
            deployment recover > /dev/null || true
            state="$(deployment show --field state | tail -n 1)"
            ;;
    esac
    case "$state" in
        failed-before-*) echo "$DEPLOYMENT_ID moved no traffic: nothing to route back" >&2; return 1 ;;
    esac
}

# Polls a URL until it answers 2xx or 3xx, or the timeout passes.
wait_for_http() {
    local url="$1"
    local timeout="${2:-300}"
    local waited=0
    until curl -fsS -o /dev/null --max-time 10 "$url"; do
        waited=$((waited + 5))
        if [ "$waited" -ge "$timeout" ]; then
            echo "Timed out after ${timeout}s waiting for $url" >&2
            return 1
        fi
        sleep 5
    done
    echo "$url answered"
}

# kubectl in the context of ${DEPLOY_ENV:-production}. A `sudo` of `as_root` drops the environment, so the context
# pin is passed to it.
#
# Usage: cluster_kubectl <kubectl args...>
cluster_kubectl() {
    cluster_placement
    as_root env KUBECONFIG="$UNDERPOST_KUBECONFIG" kubectl "$@"
}

# Waits until one node of a space-separated list is Ready: the pods of a node group need one.
#
# Usage: cluster_wait_any_node "<node> <node>..."
cluster_wait_any_node() {
    local node
    for node in $1; do
        cluster_kubectl wait --for=condition=Ready "node/${node}" --timeout=2m && return 0
    done
    return 1
}

# Installs the node's dependencies from the deploy's own package manifest and links the checkout's
# CLI globally. Every later bare `underpost` command must execute this checkout, never a package
# left behind by an older image or host preparation.
#
# A deploy id owns its dependency set the same way it owns the rest of its configuration, and
# `engine-private/conf/<deploy-id>/package.json` is where that set lives. The checkout's own
# manifest is not it: a product tree declares only what it publishes, so installing against it
# prunes packages the CLI imports — and the CLI is what pulls and repairs the checkout, so the
# node loses the ability to fix itself. A deploy with no manifest of its own installs the
# checkout's, which is the previous behaviour.
#
# Usage: install_deploy_dependencies <engine-root> [deploy-id]
install_deploy_dependencies() {
    local engine_root="${1:-$ENGINE_ROOT}"
    local deploy_id="$2"
    local manifest="engine-private/conf/$deploy_id/package.json"

    if [ -n "$deploy_id" ] && [ -f "$engine_root/$manifest" ]; then
        deploy_step "Install dependencies ($deploy_id)" \
            as_root /bin/bash -lc "cd $engine_root && cp -a ./$manifest ./package.json && npm install"
    else
        deploy_step "Install dependencies" \
            as_root /bin/bash -lc "cd $engine_root && npm install"
    fi

    # The global `underpost` is a symlink onto this checkout's entrypoint, so the link is only
    # usable while that file carries its executable mode. The mode is tracked in git; the chmod
    # is what carries a checkout that predates it, which is every node still to be synced.
    deploy_step "Link underpost CLI" \
        as_root /bin/bash -lc \
        "cd $engine_root && chmod +x ./bin/index.js && npm link --force && test -x ./bin/index.js && test \"\$(readlink -f \"\$(command -v underpost)\")\" = \"\$(readlink -f ./bin/index.js)\""
}

# Prepares the control-plane checkout of a fleet node without replacing it: the fleet sync owns its source and its
# commit. Its dependencies and host configuration are installed from that tree.
#
# Usage: prepare_fleet_host <engine-root> <deploy-id>
prepare_fleet_host() {
    local engine_root="$1" deploy_id="$2"
    install_deploy_dependencies "$engine_root" "$deploy_id"
    deploy_step "Load host config" \
        as_root /bin/bash -lc "cd $engine_root && node bin host load"
}

# Prepares the control-plane checkout at the commit the operator approved, without replacing it. The deployment
# descriptor refuses any other change in it.
#
# Usage: prepare_control_plane <engine-root> <approved-commit> <deploy-id>
prepare_control_plane() {
    local engine_root="$1" commit="$2" deploy_id="$3" head
    if [ -z "$commit" ]; then
        echo "CONTROL_PLANE_COMMIT is empty: name the approved engine commit of the control plane" >&2
        return 1
    fi
    head="$(as_root git -C "$engine_root" rev-parse HEAD)"
    if [ "$head" != "$commit" ]; then
        echo "$engine_root stands at $head, not at the approved control-plane commit $commit" >&2
        return 1
    fi
    prepare_fleet_host "$engine_root" "$deploy_id"
}

# A root shell on this host that carries UNDERPOST_RELEASE_SOURCES, the product checkouts of the private release the
# host deploys, so every CLI command reads the products from the release and never from a nested checkout.
#
# Usage: engine_shell <script> [args...]
engine_shell() {
    local script="$1"
    shift
    [ -z "${UNDERPOST_RELEASE_SOURCES:-}" ] ||
        script="export UNDERPOST_RELEASE_SOURCES=$(printf '%q' "$UNDERPOST_RELEASE_SOURCES"); $script"
    as_root /bin/bash -lc "$script" "$@"
}

# The engine CLI with an argument vector in <engine-root>, for a release: a release runs as root on the control host, so
# no sudo runs and no shell parses an argument.
#
# Usage: release_cli <engine-root> <args...>
release_cli() {
    local engine_root="$1"
    shift
    if [ "$(id -u)" != 0 ]; then
        echo "A private release runs as root on the control host" >&2
        return 1
    fi
    (cd "$engine_root" && node bin "$@")
}

# Prepares the control host for a signed private release without changing a checkout or reading a public source
# repository: the release must verify (its signatures, the control-plane runner and engine-private at its commits with
# private remotes only, its product checkouts, and every image on its nodes), then the host configuration is loaded and
# UNDERPOST_RELEASE_SOURCES names the product checkouts of the release. A release installs nothing.
#
# Usage: prepare_release_host <engine-root> <release-id>
prepare_release_host() {
    local engine_root="$1" release_id="$2"
    if [[ ! "$release_id" =~ ^rel-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$ ]]; then
        echo "RELEASE_ID='$release_id' is no private release id: plan, approve, acquire, build and transfer one first" >&2
        return 1
    fi
    deploy_step "Verify private release $release_id" \
        release_cli "$engine_root" private-release verify "$release_id"
    deploy_step "Load host config" release_cli "$engine_root" host load
    UNDERPOST_RELEASE_SOURCES="$(release_cli "$engine_root" private-release show "$release_id" --field checkouts |
        tail -n 1)"
    export UNDERPOST_RELEASE_SOURCES
}

# Brings a sibling checkout under the engine root to the tip of its repository's default branch,
# whatever state it is in: `underpost sync` clones it when `<engine-root>/<dir>` holds no checkout,
# and otherwise repoints `origin` and replaces the working tree. Replaced rather than reconciled for
# the same reason `run pull` replaces the engine itself: the checkout is a projection of its remote,
# never a place work is authored. It runs with the CLI the fleet sync installed.
#
# `dir` defaults to the repository name, so a private mirror lands where `bin/cyberia` reads its
# public repository.
#
# Usage: sync_checkout <owner/repo> [engine-root] [dir]
sync_checkout() {
    local repo="$1"
    local engine_root="${2:-$ENGINE_ROOT}"
    local dir="${3:-${repo##*/}}"

    deploy_step "Sync $dir checkout ($repo)" \
        as_root /bin/bash -lc "cd $engine_root && node bin sync ./$dir $repo"
}

# Stands a synced checkout under the engine root at an exact revision of the history it fetched.
#
# Usage: pin_checkout <dir> <revision> [engine-root]
pin_checkout() {
    deploy_step "Pin $1 at $2" \
        as_root git -C "${3:-$ENGINE_ROOT}/$1" checkout -q --detach "$2"
}

# The exact revision a product checkout stands at: in the release checkouts when the host deploys a release, else
# under the engine root.
#
# Usage: checkout_revision <dir> [engine-root]
checkout_revision() {
    as_root /bin/bash -lc "git -C ${UNDERPOST_RELEASE_SOURCES:-${2:-$ENGINE_ROOT}}/$1 rev-parse HEAD" | tr -d '\n'
}

# The in-pod bootstrap, emitted as a `--cmd` payload (comma-separated: `underpost deploy`
# splits on commas, one shell command per element).
#
# A pod starts from an image whose global `underpost` is only as new as the last image build,
# and the engine shells out to that bare command on every production path
# (`options.dev ? 'node bin' : 'underpost'`). Replacing the image's engine with this deploy's
# own source and repointing the global bin at it is what makes the pod run the CLI that
# deployed it rather than the one its image was published with.
#
# Pair it with `--skip-pull-repo-base` on the `underpost start` that follows: this *is* the pull
# `start --build` performs, so leaving it on clones and installs the same tree twice.
#
# In-pod bootstrap, emitted as a `--cmd` payload (comma-separated). Three stages, in order:
# the deploy's own source replaces the image's engine and the global bin is repointed at it;
# that CLI then stamps `container-status`, which is why the stamp cannot come first — an image
# predating the state domain answers `unknown command 'state'`. The caller appends the start.
#
# The global npm prefix is handed to the container user before either npm call: the manifest's
# `install` hook installs global tooling and `npm link` publishes the CLI there, and both write
# a tree the image left owned by root.
#
# The paths below are the container's, fixed by the image layout, and deliberately not
# `$ENGINE_ROOT`: that one names the checkout on the host running this script.
#
# A revision stands the source at that exact commit, so every pod of a release, a restart included,
# runs the source its client bundle was built from.
#
# The bootstrap removes the clone target first: the image ships `/home/dd/engine`, which the CLI of an
# older image deletes before cloning and the CLI of a newer one refuses to clone over.
#
# Usage: pod_bootstrap_cmd <deploy-id> [env] [owner/repo] [revision]
pod_bootstrap_cmd() {
    local deploy_id="$1"
    local env="${2:-production}"
    local repo="${3:-underpostnet/engine-${deploy_id#dd-}}"
    local revision="${4:-}"
    local name="${repo##*/}"
    local relocate=''

    # The monorepo clones into the engine directory already.
    if [ "$name" != engine ]; then
        relocate="mkdir -p /home/dd/engine, \
cp -a /home/dd/${name}/. /home/dd/engine/, \
rm -rf /home/dd/${name}, "
    fi

    printf '%s' "cd /home/dd, \
rm -rf /home/dd/${name}, \
underpost clone ${repo}, \
${relocate}cd /home/dd/engine, \
${revision:+git checkout -q --detach ${revision}, }sudo mkdir -p \$(npm prefix -g)/lib/node_modules \$(npm prefix -g)/bin, \
sudo chown -R \$(id -u):\$(id -g) \$(npm prefix -g)/lib/node_modules \$(npm prefix -g)/bin, \
npm install, \
npm link --force, \
test \"\$(readlink -f \"\$(command -v underpost)\")\" = \"\$(readlink -f ./bin/index.js)\", \
        underpost state set container-status ${deploy_id}-${env}-build-deployment"
}
