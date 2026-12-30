#!/bin/bash
set -euo pipefail

# Installs and initializes the MAAS region and rack controller of this host.
# It turns on no DHCP: the provisioning network is a reviewed step of its own.
[ "$(id -u)" -eq 0 ] || { echo "maas-setup.sh runs as root." >&2; exit 1; }

# A new snapd installs nothing before its first setup ends.
snap wait system seed.loaded

# Install jq for JSON parsing
snap install jq

# Install MAAS
snap install maas
command -v maas >/dev/null || PATH="$PATH:/var/lib/snapd/snap/bin"

# Get default interface and IP address
INTERFACE=$(ip route | grep default | awk '{print $5}')
IP_ADDRESS=$(ip -4 addr show dev "$INTERFACE" | grep -oP '(?<=inet\s)\d+(\.\d+){3}')

# Change to the engine directory (assuming this is where your MAAS related configs are)
cd /home/dd/engine

# Extract configuration values from secrets
DB_PG_MAAS_USER=$(node bin host get --plain DB_PG_MAAS_USER)
DB_PG_MAAS_PASS=$(node bin host get --plain DB_PG_MAAS_PASS)
DB_PG_MAAS_HOST=$(node bin host get --plain DB_PG_MAAS_HOST)
DB_PG_MAAS_NAME=$(node bin host get --plain DB_PG_MAAS_NAME)

MAAS_ADMIN_USERNAME=$(node bin host get --plain MAAS_ADMIN_USERNAME)
MAAS_ADMIN_EMAIL=$(node bin host get --plain MAAS_ADMIN_EMAIL)
MAAS_ADMIN_PASS=$(node bin host get --plain MAAS_ADMIN_PASS)

# Initialize MAAS region+rack controller
maas init region+rack \
    --database-uri "postgres://${DB_PG_MAAS_USER}:${DB_PG_MAAS_PASS}@${DB_PG_MAAS_HOST}/${DB_PG_MAAS_NAME}" \
    --maas-url http://${IP_ADDRESS}:5240/MAAS

# Allow MAAS to initialize (wait for services to come up)
echo "Waiting for MAAS to initialize..."
sleep 30

# Create MAAS administrator account
maas createadmin \
    --username "$MAAS_ADMIN_USERNAME" \
    --password "$MAAS_ADMIN_PASS" \
    --email "$MAAS_ADMIN_EMAIL"

# Get the API key for the admin user
APIKEY=$(maas apikey --username "$MAAS_ADMIN_USERNAME")

# Login to MAAS using the admin profile
echo "Logging into MAAS..."
maas login "$MAAS_ADMIN_USERNAME" "http://localhost:5240/MAAS/" "$APIKEY"

# Set upstream DNS for MAAS
echo "Setting upstream DNS to 8.8.8.8..."
maas "$MAAS_ADMIN_USERNAME" maas set-config name=upstream_dns value=8.8.8.8

# Disable the MAAS HTTP proxy
echo "Disabling MAAS HTTP proxy..."
maas "$MAAS_ADMIN_USERNAME" maas set-config name=enable_http_proxy value=false

# Disable DNSSEC validation
echo "Disabling DNSSEC validation..."
maas "$MAAS_ADMIN_USERNAME" maas set-config name=dnssec_validation value=no

# Set network discovery interval to 10 minutes (600 seconds)
echo "Setting network discovery interval to 10 minutes..."
maas "$MAAS_ADMIN_USERNAME" maas set-config name=active_discovery_interval value=600

echo "MAAS setup script completed: DHCP stays off until the provisioning network is configured."
