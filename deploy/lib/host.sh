# Host preparation of the deploy scripts. Sourced, never executed directly.
# Requires lib/github-actions-logging.sh for deploy_step.

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$LIB_DIR/config.sh"

# The host configuration store, if this node has one.
#
# Every step below drives the CLI through `sudo`, so the store the CLI writes is root's, not the
# store of whoever sourced this file. Both are looked at, the sourcing account first, so a script
# run as root and a script run as an operator with sudo read the same node configuration.
#
# Usage: host_config_path
host_config_path() {
    local root path

    # An explicit root names the store, as UNDERPOST_CONFIG_DIR does for the CLI.
    if [ -n "${UNDERPOST_CONFIG_DIR:-}" ]; then
        path="$UNDERPOST_CONFIG_DIR/.env"
        [ -f "$path" ] && printf '%s' "$path"
        return 0
    fi

    root="$(npm root -g 2>/dev/null)" || root=''
    path="$root/underpost/.env"
    if [ -n "$root" ] && [ -f "$path" ]; then
        printf '%s' "$path"
        return 0
    fi

    # Only when the sourcing account has no store of its own: `sudo -n` is non-interactive, so a
    # host without passwordless sudo declines instead of prompting.
    root="$(sudo -n -- /bin/bash -lc 'npm root -g' 2>/dev/null)" || root=''
    path="$root/underpost/.env"
    if [ -n "$root" ] && [ -f "$path" ]; then
        printf '%s' "$path"
        return 0
    fi

    # A host without a global installation keeps the store in the user configuration root.
    path="${XDG_CONFIG_HOME:-$HOME/.config}/underpost/.env"
    [ -f "$path" ] && printf '%s' "$path"

    return 0
}

# One key of this node's resolved host configuration, read straight out of the store the host
# domain owns (`underpost host get|set`). Pure shell for the same reason `deploy_id_from_repo`
# is: it resolves the manifest that makes that CLI runnable, so it cannot ask the CLI.
#
# Usage: host_config <key>
host_config() {
    local key="$1" path value

    path="$(host_config_path)"
    [ -n "$path" ] || return 0

    value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$path" | tail -n 1)"
    value="${value%"${value##*[![:space:]]}"}"
    value="${value%\"}"
    value="${value#\"}"
    value="${value%\'}"
    value="${value#\'}"
    printf '%s' "$value"
}

# The repository pair a node prepares itself from: the environment, then the node's own host
# configuration, where `underpost wireguard --sync` records the pair it moved the node onto.
# Named nowhere else — left empty, the pull resolves the pairing itself.
ENGINE_SRC_REPO="${ENGINE_SRC_REPO:-$(host_config ENGINE_SRC_REPO)}"
ENGINE_SRC_PRIVATE_REPO="${ENGINE_SRC_PRIVATE_REPO:-$(host_config ENGINE_SRC_PRIVATE_REPO)}"

# The deploy id a source repository belongs to: `engine-cyberia`, `engine-cyberia-private` and
# `engine-cyberia-config-private` are all `dd-cyberia`. The shell twin of `parseRepositoryName`
# (@underpostnet/runtime/repository), in the same match order. Pure shell on
# purpose — it resolves the manifest that makes the CLI runnable, so it cannot be resolved by
# running the CLI. Prints nothing for a repository that names no deploy (the engine, its
# configuration repository, a product repository), which callers read as "leave the checkout's own".
#
# Usage: deploy_id_from_repo [owner/repo]
deploy_id_from_repo() {
    local name="${1:-$ENGINE_SRC_REPO}"
    name="${name##*/}"
    name="${name%.git}"
    case "$name" in
        engine | engine-private) return 0 ;;
        engine-ghpkg-*) name="${name#engine-ghpkg-}" ;;
        engine-*-config-private) name="${name#engine-}"; name="${name%-config-private}" ;;
        engine-*-private) name="${name#engine-}"; name="${name%-private}" ;;
        engine-*) name="${name#engine-}" ;;
        *) return 0 ;;
    esac

    [ -n "$name" ] && printf 'dd-%s' "$name"
}

# The engine source repository of a deploy id on a source channel: `engine-<id>` on public,
# `engine-<id>-private` on private. Pure shell for the same reason as
# `deploy_id_from_repo`: the repository it names is the one that makes the CLI runnable.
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
# Needs the engine installed, so it runs after prepare_host.
#
# Usage: source_repository <owner/repo> <public|private> [engine-root]
source_repository() {
    sudo -n -- /bin/bash -lc "cd ${3:-$ENGINE_ROOT} && node bin source-release repository $1 --channel $2" | tail -n 1
}

# The placement of ${DEPLOY_ENV:-production} from engine-private/deploy/conf.cluster.json, read once
# from the CLI resolver: UNDERPOST_KUBECONFIG pins its context, UNDERPOST_NAMESPACE_<RESOURCE> names
# the namespace of each resource, for ${DEPLOY_ID} when the script sets it, so a migration that moves
# that deployment alone places it, and UNDERPOST_NODES_<CATEGORY> the nodes of its node group, separated by spaces.
# Call it in the shell that reads the variables, never inside a
# deploy_step. Needs the engine installed, so it runs after prepare_host.
#
# Usage: cluster_placement
cluster_placement() {
    local placement

    [ -n "${UNDERPOST_NAMESPACE_WORKLOADS:-}" ] && return 0
    placement="$(sudo -n -- /bin/bash -lc "cd $ENGINE_ROOT && node bin namespace env --env ${DEPLOY_ENV:-production}${DEPLOY_ID:+ --deploy-id $DEPLOY_ID}" | tail -n 1)" || return 1
    case "$placement" in
        UNDERPOST_KUBECONFIG=*) eval "$placement" ;;
        *) echo "The CLI printed no placement: $placement" >&2; return 1 ;;
    esac
}

# Stops the script when the state of ${DEPLOY_ID} in ${DEPLOY_ENV:-production} does not take the operation: `--init`
# takes an uninitialized target, `--sync` and no flag take an initialized one. A target that is in an operation, is
# inconsistent or gives no answer takes none. Read-only. Needs the engine installed, so it runs after prepare_host
# and before the first write.
#
# Usage: require_deploy_state [--sync|--init]
require_deploy_state() {
    deploy_step "Check $DEPLOY_ID deployment state" \
        sudo -n -- /bin/bash -lc \
        "cd $ENGINE_ROOT && node bin run deploy-state --deploy-id $DEPLOY_ID --env ${DEPLOY_ENV:-production}${1:+ $1}"
}

# The options of `run sync` for ${DEPLOY_ID} in ${DEPLOY_ENV:-production}. REPLICAS names the pods of the colour; without
# it the rollout resolves the count. A production pod runs the image and the command of its deployment. Any other pod
# clones its source and builds it at start.
#
# Usage: rollout_flags
rollout_flags() {
    local env="${DEPLOY_ENV:-production}"
    local flags="--deploy-id $DEPLOY_ID --env $env --kubeadm"

    flags="$flags${REPLICAS:+ --replicas $REPLICAS}${DEPLOY_SSH_KEY_PATH:+ --ssh-key-path $DEPLOY_SSH_KEY_PATH}"
    if [ "$env" != production ]; then
        flags="$flags --cmd '$(pod_bootstrap_cmd "$DEPLOY_ID" "$env" "${ENGINE_SRC_REPO:-$(engine_source_repo "$DEPLOY_ID" private)}"), \
underpost start $DEPLOY_ID $env --build --run --skip-pull-repo-base'"
    fi
    printf '%s' "$flags"
}

# kubectl in the context of ${DEPLOY_ENV:-production}. `sudo` drops the environment, so the context
# pin is passed to it.
#
# Usage: cluster_kubectl <kubectl args...>
cluster_kubectl() {
    cluster_placement
    sudo -n -- env KUBECONFIG="$UNDERPOST_KUBECONFIG" kubectl "$@"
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
            sudo -n -- /bin/bash -lc "cd $engine_root && cp -a ./$manifest ./package.json && npm install"
    else
        deploy_step "Install dependencies" \
            sudo -n -- /bin/bash -lc "cd $engine_root && npm install"
    fi

    # The global `underpost` is a symlink onto this checkout's entrypoint, so the link is only
    # usable while that file carries its executable mode. The mode is tracked in git; the chmod
    # is what carries a checkout that predates it, which is every node still to be synced.
    deploy_step "Link underpost CLI" \
        sudo -n -- /bin/bash -lc \
        "cd $engine_root && chmod +x ./bin/index.js && npm link --force && test -x ./bin/index.js && test \"\$(readlink -f \"\$(command -v underpost)\")\" = \"\$(readlink -f ./bin/index.js)\""
}

# Brings a node to the state every deploy assumes: the engine source at HEAD, its dependencies
# installed, its CLI globally linked, and the host configuration loaded into the underpost root
# env store. `host load` is the one entry point for that store — see `underpost host`.
#
# Dependencies are installed before the pull, not only after: the pull runs through this
# checkout's own CLI, so a tree whose node_modules no longer match its manifest cannot repair
# itself — the entrypoint fails to import long before it can replace the source. They are
# installed again after it, because the pull resets the checkout to its remote and takes
# `package.json` with it.
prepare_host() {
    local engine_root="${1:-$ENGINE_ROOT}"
    local src_repo="${2:-$ENGINE_SRC_REPO}"
    local src_private_repo="${3:-$ENGINE_SRC_PRIVATE_REPO}"
    local deploy_id="${4:-$(deploy_id_from_repo "$src_repo")}"

    install_deploy_dependencies "$engine_root" "$deploy_id"

    deploy_step "Pull repository" \
        sudo -n -- /bin/bash -lc \
        "cd $engine_root && node bin run pull $src_repo${src_private_repo:+ --repo-engine-private $src_private_repo}"

    install_deploy_dependencies "$engine_root" "$deploy_id"

    deploy_step "Load host config" \
        sudo -n -- /bin/bash -lc "cd $engine_root && node bin host load"
}

# Prepares the control-plane checkout without replacing it. The control plane is the canonical engine at the commit
# the operator approved; a workload source never replaces it. Its dependencies and host configuration are installed
# from that tree; the deployment descriptor refuses any other change in it.
#
# Usage: prepare_control_plane <engine-root> <approved-commit> <deploy-id>
prepare_control_plane() {
    local engine_root="$1" commit="$2" deploy_id="$3" head
    if [ -z "$commit" ]; then
        echo "CONTROL_PLANE_COMMIT is empty: name the approved engine commit of the control plane" >&2
        return 1
    fi
    head="$(sudo -n -- git -C "$engine_root" rev-parse HEAD)"
    if [ "$head" != "$commit" ]; then
        echo "$engine_root stands at $head, not at the approved control-plane commit $commit" >&2
        return 1
    fi
    install_deploy_dependencies "$engine_root" "$deploy_id"
    deploy_step "Load host config" \
        sudo -n -- /bin/bash -lc "cd $engine_root && node bin host load"
}

# Brings a sibling checkout under the engine root to the tip of its repository's default branch,
# whatever state it is in: `underpost sync` clones it when `<engine-root>/<dir>` holds no checkout,
# and otherwise repoints `origin` and replaces the working tree. Replaced rather than reconciled for
# the same reason `run pull` replaces the engine itself: the checkout is a projection of its remote,
# never a place work is authored. It runs after `prepare_host`, with the CLI that step installed.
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
        sudo -n -- /bin/bash -lc "cd $engine_root && node bin sync ./$dir $repo"
}

# Stands a synced checkout under the engine root at an exact revision of the history it fetched.
#
# Usage: pin_checkout <dir> <revision> [engine-root]
pin_checkout() {
    deploy_step "Pin $1 at $2" \
        sudo -n -- git -C "${3:-$ENGINE_ROOT}/$1" checkout -q --detach "$2"
}

# The exact revision a checkout under the engine root stands at.
#
# Usage: checkout_revision <dir> [engine-root]
checkout_revision() {
    sudo -n -- /bin/bash -lc "git -C ${2:-$ENGINE_ROOT}/$1 rev-parse HEAD" | tr -d '\n'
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
