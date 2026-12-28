#!/usr/bin/env bash
set -euo pipefail

# Installs the base packages of a Rocky Linux host. The package list comes from the one Rocky package manifest,
# packages/underpost-cli/src/server/provisioning/rocky-baseline.js: `node bin cluster --init-host` gives it.
#   sudo ./scripts/rocky-setup.sh [--install-dev] -- <package>...

PACKAGES=()

# Defaults
INSTALL_DEV=0

# Parse CLI args (simple)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-dev|--yes-dev)
      INSTALL_DEV=1
      shift
      ;;
    --no-install-dev)
      INSTALL_DEV=0
      shift
      ;;
    --help|-h)
      cat <<EOF
Usage: sudo ./scripts/rocky-setup.sh [options] -- <package>...

Options:
  --install-dev, --yes-dev    Install Development Tools group (gcc, make, etc.)
  --no-install-dev            Explicitly skip Development Tools
  --help, -h                  Show this help and exit

The packages come from the Rocky package manifest (rocky-baseline.js). INSTALL_DEV=1 enables development tools.
EOF
      exit 0
      ;;
    --)
      shift
      PACKAGES=("$@")
      break
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

[ "${#PACKAGES[@]}" -gt 0 ] || { echo "No packages: give the list of the Rocky package manifest after --" >&2; exit 1; }
for package in "${PACKAGES[@]}"; do
  [[ "$package" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || { echo "Invalid package name: $package" >&2; exit 1; }
done

# Environment variable overrides (if set)
if [[ "${INSTALL_DEV:-}" =~ ^(1|y|yes|true)$ ]]; then
  INSTALL_DEV=1
fi

# NFS stores no file capability: on an NFS root, dnf installs a package without its capabilities.
DNF_CONFIG=${DNF_CONFIG:-/etc/dnf/dnf.conf}
if [ "$(stat -f -c %T /)" = nfs ] && ! grep -q '^tsflags=.*nocaps' "$DNF_CONFIG"; then
  if grep -q '^tsflags=' "$DNF_CONFIG"; then
    sed -i 's/^tsflags=.*/&,nocaps/' "$DNF_CONFIG"
  else
    echo 'tsflags=nocaps' >> "$DNF_CONFIG"
  fi
fi

# Refresh cache and install basic packages
echo "[+] Refreshing DNF cache..."
dnf makecache --refresh -y

echo "[+] Installing base packages: ${#PACKAGES[@]} packages"
dnf install "${PACKAGES[@]}" -y

# Decide on Development Tools
if [[ $INSTALL_DEV -eq 1 ]]; then
  echo "[+] Installing Development Tools..."
  dnf groupinstall "Development Tools" -y
else
  echo "[+] Skipping Development Tools. To enable, run with --install-dev or set INSTALL_DEV=1"
fi

echo "[+] Updating all packages to latest versions..."
dnf update -y --skip-broken --nobest

# Cleanup
echo "[+] Cleanup: remove unnecessary packages and old metadata"
dnf autoremove -y
dnf clean all

echo "[+] Setup complete! Rocky Linux is now configured with the recommended base packages."
