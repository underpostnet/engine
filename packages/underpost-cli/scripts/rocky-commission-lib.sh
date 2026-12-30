# shellcheck shell=bash
# The functions of the ephemeral commissioning environment of a Rocky install: the checks of the signed plan and of
# the machine, the primary-internal-v1 selection of the install disk, the installer, and the forced command of the
# controller key. kickstart.js writes this file to /run/underpost/lib.sh; /run/underpost/env holds the values of the
# kickstart. Nothing here writes a disk without a verified plan and a selected disk, and a timeout is never an
# approval.

UNDERPOST_RUN=${UNDERPOST_RUN:-/run/underpost}
SYS=${UNDERPOST_SYS:-/sys}
DEV_ROOT=${UNDERPOST_DEV_ROOT:-}
MOUNTS=${UNDERPOST_MOUNTS:-/proc/mounts}
SWAPS=${UNDERPOST_SWAPS:-/proc/swaps}
CMDLINE=${UNDERPOST_CMDLINE:-/proc/cmdline}
MEDIUM=${UNDERPOST_MEDIUM:-$UNDERPOST_RUN/medium}
LIB_FILE=${UNDERPOST_LIB:-$UNDERPOST_RUN/lib.sh}
PLAN_DIR="$UNDERPOST_RUN/plan"
TARGET=${UNDERPOST_TARGET:-/mnt/sysimage-underpost}
KS_LOG=${KS_LOG:-/tmp/ks-pre.log}
REPORT_SECONDS=${UNDERPOST_REPORT_SECONDS:-5}
COMMISSION_PATH=/usr/local/libexec/underpost/commission
PLAN_NAMESPACE=underpost-commissioning
STORAGE_POLICY=primary-internal-v1
DISK_BY_ID='^/dev/disk/by-id/[A-Za-z0-9._:-]+$'

# show_banner: the Underpost banner at the top of a clear console, above every line of log.
show_banner() {
  { printf '\033[2J\033[H'; sed 's/$/\r/' "$UNDERPOST_RUN/banner"; printf '\r\n'; } > /dev/console 2> /dev/null || true
}

log() {
  printf '%s: %s\n' "$(date -u +%FT%TZ)" "$*" >> "$KS_LOG"
  printf '[underpost] %s\r\n' "$*" > /dev/console 2> /dev/null || true
}

refuse() {
  echo "underpost: $*" >&2
  return 3
}

# json_get <file> <dot.path>: one field of a JSON file as text, a list one item per line. Exit 3 when absent.
json_get() {
  python3 -c '
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split("."):
    if not isinstance(value, dict) or key not in value:
        sys.exit(3)
    value = value[key]
if value is None:
    sys.exit(3)
if isinstance(value, list):
    print("\n".join(str(item) for item in value))
elif isinstance(value, bool):
    print("true" if value else "false")
else:
    print(value)
' "$1" "$2"
}

# make_dir <mode> <directory>... and put_file <mode> <source> <target>: the installer image has no install command.
make_dir() {
  local mode=$1
  shift
  mkdir -p "$@" && chmod "$mode" "$@"
}
put_file() { (umask 077 && cp "$2" "$3") && chmod "$1" "$3"; }

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# report_status <file>: sends a status file to the boot server of the controller, for its log only. A boot from the
# commissioning medium has no boot server.
report_status() {
  local plan
  plan=$(boot_arg underpost.plan) || return 0
  curl -fsS --max-time 5 -o /dev/null -H 'content-type: application/json' --data-binary "@$1" \
    "$PLAN_BASE_URL/$plan/status" 2> /dev/null || true
}

# progress <stage> <detail>: the state of the installer, which the controller reads over SSH and gets as a status.
progress() {
  python3 -c 'import json, sys, time
json.dump({"stage": sys.argv[1], "detail": sys.argv[2], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
          open(sys.argv[3] + ".next", "w"))' "$1" "${2:-}" "$UNDERPOST_RUN/progress.json"
  mv -f "$UNDERPOST_RUN/progress.json.next" "$UNDERPOST_RUN/progress.json"
  log "$1: ${2:-}"
  report_status "$UNDERPOST_RUN/progress.json"
}

# report_output <step>: copies the output of a long command from stdin to $KS_LOG. Each $REPORT_SECONDS seconds it sends
# the time of the step and, for dnf, the package it works on as progress: a silent command is still seen to run.
report_output() {
  local step=$1 line detail='' code began=$SECONDS next=$((SECONDS + REPORT_SECONDS))
  local download='^\(([0-9]+)/([0-9]+)\): ([^ ]+)' change='^ +(Installing|Running scriptlet|Verifying) *: +([^ ]+) +([0-9]+)/([0-9]+)'
  while :; do
    code=0
    IFS= read -r -t "$REPORT_SECONDS" line || code=$?
    [ -z "$line" ] || printf '%s\n' "$line" >> "$KS_LOG"
    if [[ "$line" =~ $download ]]; then
      detail=": downloaded ${BASH_REMATCH[1]} of ${BASH_REMATCH[2]}, ${BASH_REMATCH[3]}"
    elif [[ "$line" =~ $change ]]; then
      detail=": ${BASH_REMATCH[1],,} ${BASH_REMATCH[3]} of ${BASH_REMATCH[4]}, ${BASH_REMATCH[2]}"
    fi
    # A read that ends above 128 is a timeout; another failure is the end of the output.
    [ "$code" = 0 ] || [ "$code" -gt 128 ] || return 0
    [ "$SECONDS" -ge "$next" ] || continue
    progress installing "$step$detail ($((SECONDS - began)) s)"
    next=$((SECONDS + REPORT_SECONDS))
  done
}

# The MAC addresses of this machine, one per line.
local_macs() {
  local file
  for file in "$SYS"/class/net/*/address; do
    [ -f "$file" ] || continue
    [ "$(basename "$(dirname "$file")")" != lo ] || continue
    tr 'A-F' 'a-f' < "$file"
  done | grep -v '^00:00:00:00:00:00$' | sort -u
}

# machine_problems <plan.json>: why this machine is not the machine of the plan; empty when it is.
machine_problems() {
  local plan=$1 mac found=''
  while read -r mac; do
    [ -n "$mac" ] || continue
    if local_macs | grep -qxF "$mac"; then found=$mac; fi
  done < <(json_get "$plan" spec.hardware.macAddresses)
  [ -n "$found" ] || echo "no MAC address of this machine is a MAC address of the plan: $(local_macs | tr '\n' ' ')"
}

# The kickstart this boot runs: the kickstart of the medium, else the copy of the installer.
kickstart_file() {
  if [ -n "${UNDERPOST_KICKSTART:-}" ]; then
    echo "$UNDERPOST_KICKSTART"
  elif [ -f "$MEDIUM/ks.cfg" ]; then
    echo "$MEDIUM/ks.cfg"
  else
    echo /run/install/ks.cfg
  fi
}

# boot_arg <name>: the value of one kernel argument of this boot. Exit 1 when the boot has none.
boot_arg() {
  tr ' ' '\n' < "$CMDLINE" | sed -n "s/^$1=//p" | head -n 1 | grep .
}

# select_disk [<by-id name>]: the primary-internal-v1 selection of the install disk, as JSON. The status is
# selected, ambiguous, none or rejected; only selected installs. It reads sysfs, /dev/disk/by-id, the mounts and the
# swaps. Each whole disk is a candidate with the rule that excludes it. Exactly one eligible internal disk is
# selected; two or more are ambiguous, whatever their bus or size. Vendor, model and serial are evidence only. A
# by-id name of the node document chooses among eligible disks, never past an exclusion.
select_disk() {
  python3 - "$SYS" "$DEV_ROOT" "$MOUNTS" "$SWAPS" "${1:-}" << 'PY'
import glob, json, os, re, sys

sysfs, root, mounts, swaps, override = sys.argv[1:6]
POLICY = "primary-internal-v1"
MIN_BYTES = 16 << 30
blocks = os.path.join(sysfs, "block")


def read(*parts):
    try:
        return open(os.path.join(*parts)).read().strip()
    except OSError:
        return ""


def answer(status, reason, chosen=None, candidates=()):
    print(json.dumps({"status": status, "policy": POLICY, "device": chosen["byId"][0] if chosen else "",
                      "path": chosen["path"] if chosen else "", "reason": reason, "candidates": list(candidates)},
                     sort_keys=True))
    sys.exit(0)


def nvme_transport(name):
    found = read(blocks, name, "device", "transport")
    if found:
        return found
    for subsystem in glob.glob(os.path.join(sysfs, "class", "nvme-subsystem", "*")):
        if os.path.exists(os.path.join(subsystem, name)):
            kinds = {read(path) for path in glob.glob(os.path.join(subsystem, "nvme*", "transport"))}
            return kinds.pop() if len(kinds) == 1 else ""
    return ""


def bus_of(name, path):
    """The bus of a whole disk, and the rule that excludes it."""
    if re.fullmatch(r"sr[0-9]+", name) or read(blocks, name, "device", "type") == "5":
        return "", "an optical device"
    if name.startswith("loop"):
        return "", "a loop device"
    if name.startswith(("ram", "zram")):
        return "", "a RAM disk"
    if re.fullmatch(r"mmcblk[0-9]+(boot[0-9]+|rpmb)", name):
        return "", "an eMMC boot or RPMB area"
    if "/usb" in path:
        return "usb", "a USB disk"
    if "/nvme" in path:
        transport = nvme_transport(name)
        return "nvme", "" if transport == "pcie" else "an NVMe disk over " + (transport or "an unknown transport")
    if "/devices/virtual/" in path or re.search(r"/(virtio[0-9]*|xen|vbd-|vmbus|VMBUS)", path):
        return "", "a virtual block device"
    if "/mmc_host/" in path:
        card = read(blocks, name, "device", "type")
        return "mmc", "" if card == "MMC" else "an " + (card or "unknown") + " card, not internal eMMC"
    if re.search(r"/(session[0-9]+|rport-)", path):
        return "", "a network block device"
    if "/ata" in path:
        return "sata", ""
    if re.search(r"/(end_device-|sas_|expander-)", path):
        return "sas", ""
    if re.search(r"/host[0-9]+/target", path):
        return "scsi", ""
    return "", "on no internal bus"


if not os.path.isdir(blocks):
    answer("rejected", blocks + " lists no block devices")
by_id = {}
for link in sorted(glob.glob(root + "/dev/disk/by-id/*")):
    if "-part" not in os.path.basename(link):
        by_id.setdefault(os.path.basename(os.path.realpath(link)), []).append("/dev/disk/by-id/" + os.path.basename(link))
busy = {}
for line in open(mounts):
    fields = line.split()
    if len(fields) > 1 and fields[0].startswith("/dev/"):
        busy.setdefault(os.path.basename(os.path.realpath(root + fields[0])), "mounted at " + fields[1])
if os.path.isfile(swaps):
    for line in open(swaps).read().splitlines()[1:]:
        if line.split() and line.split()[0].startswith("/dev/"):
            busy.setdefault(os.path.basename(os.path.realpath(root + line.split()[0])), "an active swap")
candidates = []
for name in sorted(os.listdir(blocks)):
    block = os.path.join(blocks, name)
    bus, excluded = bus_of(name, os.path.realpath(block))
    size = int(read(block, "size") or 0) * 512
    rotational = read(block, "queue", "rotational") == "1"
    kind = {"nvme": "nvme", "mmc": "emmc"}.get(bus, "")
    if bus in ("sata", "sas", "scsi"):
        kind = "hdd" if rotational else "ssd"
    parts = sorted(entry for entry in os.listdir(block) if entry.startswith(name) and os.path.isdir(os.path.join(block, entry)))
    holders = sorted({holder for directory in [block] + [os.path.join(block, part) for part in parts]
                      if os.path.isdir(os.path.join(directory, "holders"))
                      for holder in os.listdir(os.path.join(directory, "holders"))})
    used = [part + " is " + busy[part] for part in [name] + parts if part in busy]
    if not excluded:
        if read(block, "removable") == "1":
            excluded = "removable"
        elif read(block, "ro") == "1":
            excluded = "read-only"
        elif size < MIN_BYTES:
            excluded = "smaller than %d bytes" % MIN_BYTES
        elif holders:
            excluded = "held by " + ", ".join(holders)
        elif used:
            excluded = "in use: " + "; ".join(used)
        elif not by_id.get(name):
            excluded = "without a /dev/disk/by-id/ name"
    candidates.append({"name": name, "path": "/dev/" + name, "byId": by_id.get(name, []), "bus": bus, "kind": kind,
                       "sizeBytes": size, "rotational": rotational, "removable": read(block, "removable") == "1",
                       "readOnly": read(block, "ro") == "1", "model": read(block, "device", "model"),
                       "serial": read(block, "device", "serial") or read(block, "serial"),
                       "excluded": excluded or None})
eligible = [candidate for candidate in candidates if not candidate["excluded"]]
if override:
    named = [candidate for candidate in candidates if override in candidate["byId"]]
    if not named:
        answer("rejected", override + " names no whole disk of this machine", candidates=candidates)
    if named[0]["excluded"]:
        answer("rejected", override + " is " + named[0]["excluded"], candidates=candidates)
    answer("selected", "the disk the node document names", named[0], candidates)
if not eligible:
    answer("none", "no internal disk is eligible", candidates=candidates)
if len(eligible) > 1:
    named = ["%s, %d GiB" % (candidate["byId"][0], candidate["sizeBytes"] >> 30) for candidate in eligible]
    answer("ambiguous", "%d internal disks are eligible (%s): name one with baremetal <node-id> --configure "
           "--disk-by-id, then make a new plan" % (len(eligible), "; ".join(named)), candidates=candidates)
answer("selected", "the unique eligible internal disk", eligible[0], candidates)
PY
}

# lvm_idle_groups: the LVM volume groups whose logical volumes are all closed, one per line. A mounted, swapping
# or held volume is open.
lvm_idle_groups() {
  lvs --noheadings --separator : -o vg_name,lv_device_open 2> /dev/null | python3 -c '
import sys

groups = {}
for line in sys.stdin:
    fields = [field.strip() for field in line.split(":")]
    if len(fields) == 2 and fields[0]:
        groups.setdefault(fields[0], []).append(fields[1])
print("\n".join(sorted(group for group, opened in groups.items() if not any(opened))))'
}

# release_lvm: deactivates the volume groups of an old install that this environment activated and does not use:
# a group with an open volume stays active, and keeps its disk out of the selection.
release_lvm() {
  command -v vgchange > /dev/null 2>&1 || return 0
  local group
  for group in $(lvm_idle_groups); do
    if vgchange -an "$group" >> "$KS_LOG" 2>&1; then
      log "deactivated the volume group $group of an old install"
    else
      log "the volume group $group stays active: its disk is held"
    fi
  done
}

# disk_problems <plan.json> <by-id name>: why the disk is not the selected install disk now; empty when it is. The
# selection runs again, so a changed disk or a selection that is no longer unique stops the write.
disk_problems() {
  local override
  override=$(json_get "$1" spec.storage.device 2> /dev/null || true)
  python3 - "$(select_disk "$override")" "$2" << 'PY'
import json, sys

selection, device = json.loads(sys.argv[1]), sys.argv[2]
if selection["status"] != "selected":
    print("the disk selection is %s: %s" % (selection["status"], selection["reason"]))
elif selection["device"] != device:
    print("the selected disk is %s now, not %s" % (selection["device"], device))
PY
}

# verified_by_authority <file>: whether the authority signed a file in the commissioning namespace.
verified_by_authority() {
  local signers="$UNDERPOST_RUN/allowed_signers"
  printf '%s\n' "$AUTHORITY_SIGNER" > "$signers"
  ssh-keygen -Y verify -f "$signers" -I authority -n "$PLAN_NAMESPACE" -s "$1.sig" < "$1" > /dev/null 2>&1
}

# plan_problems <dir>: why the plan of a plan directory is not valid on this machine now; empty when it is. Each
# artifact the plan binds must be the file this boot runs: the kickstart, the library and the scripts.
plan_problems() {
  local dir=$1
  if ! verified_by_authority "$dir/plan.json"; then
    echo "the authority did not sign the plan"
    return 0
  fi
  python3 - "$dir" "$NODE_ID" "$WORKFLOW_ID" "$(kickstart_file)" "$LIB_FILE" "$STORAGE_POLICY" << 'PY'
import calendar, hashlib, json, os, sys, time

directory, node, workflow, kickstart, library, policy = sys.argv[1:7]
plan = json.load(open(os.path.join(directory, "plan.json")))
files = {"kickstart": kickstart, "library": library, "system": os.path.join(directory, "system.sh"),
         "commission": os.path.join(directory, "commission.sh"), "console": os.path.join(directory, "console")}
problems = []
if plan.get("nodeId") != node or plan["spec"]["identity"]["nodeId"] != node:
    problems.append(f"the plan is for node {plan.get('nodeId')}, not {node}")
if plan.get("workflowId") != workflow:
    problems.append(f"the plan is for workflow {plan.get('workflowId')}, not {workflow}")
if calendar.timegm(time.strptime(plan["expiresAt"][:19], "%Y-%m-%dT%H:%M:%S")) <= time.time():
    problems.append(f"the plan expired at {plan['expiresAt']}")
storage = plan["spec"]["storage"]
if (plan.get("approval") or {}).get("storage") != storage or storage.get("policy") != policy or storage.get("action") != "wipe-and-install":
    problems.append("the plan approves no wipe-and-install of the %s disk" % policy)
for name, path in files.items():
    bound = (plan.get("artifacts") or {}).get(name)
    if not os.path.isfile(path) or hashlib.sha256(open(path, "rb").read()).hexdigest() != bound:
        problems.append(f"the {name} of this boot is not the {name} of the plan")
print("\n".join(problems))
PY
  machine_problems "$dir/plan.json"
}

# write_problems <dir> <by-id name>: every check of the plan, the machine and the disk; empty when the plan
# authorizes the write of that disk now.
write_problems() {
  local problems
  [[ "${2:-}" =~ $DISK_BY_ID ]] || {
    printf '%s is no /dev/disk/by-id/ name' "${2:-(none)}"
    return 0
  }
  problems=$(plan_problems "$1")
  [ -n "$problems" ] || problems=$(disk_problems "$1/plan.json" "$2")
  printf '%s' "$problems"
}

# gpg_fingerprint <armored key>: the OpenPGP v4 fingerprint of the first public key of an armored key file.
gpg_fingerprint() {
  python3 - "$1" << 'PY'
import base64, hashlib, re, sys

text = open(sys.argv[1]).read()
block = re.search(r"-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n(.*?)-----END PGP PUBLIC KEY BLOCK-----", text, re.S)
if not block:
    sys.exit(3)
lines = block.group(1).replace("\r", "").split("\n")
start = lines.index("") + 1 if "" in lines else 0
data = base64.b64decode("".join(line for line in lines[start:] if line and not line.startswith("=")))
first = data[0]
if first & 0x40:
    tag, octet = first & 0x3F, data[1]
    if octet < 192:
        length, header = octet, 2
    elif octet < 224:
        length, header = ((octet - 192) << 8) + data[2] + 192, 3
    else:
        length, header = int.from_bytes(data[2:6], "big"), 6
else:
    tag, kind = (first >> 2) & 0x0F, first & 0x03
    size = {0: 1, 1: 2, 2: 4}[kind]
    length, header = int.from_bytes(data[1 : 1 + size], "big"), 1 + size
body = data[header : header + length]
if tag != 6 or body[0] != 4:
    sys.exit(3)
print(hashlib.sha1(b"\x99" + len(body).to_bytes(2, "big") + body).hexdigest().upper())
PY
}

# The inventory of this machine, as JSON: environment, machine identity as evidence, MAC addresses, interfaces, the
# disk selection, and the digest of the plan and of each artifact this boot runs.
inventory_json() {
  local override
  override=$(json_get "$PLAN_DIR/plan.json" spec.storage.device 2> /dev/null || true)
  python3 - "$SYS" "$PLAN_DIR" "$(kickstart_file)" "$LIB_FILE" "$(select_disk "$override")" << 'PY'
import glob, hashlib, json, os, platform, sys

sysfs, plan_dir, kickstart, library, selection = sys.argv[1:6]
digest = lambda path: hashlib.sha256(open(path, "rb").read()).hexdigest() if os.path.isfile(path) else ""
files = {"kickstart": kickstart, "library": library, "system": os.path.join(plan_dir, "system.sh"),
         "commission": os.path.join(plan_dir, "commission.sh"), "console": os.path.join(plan_dir, "console")}
read = lambda path: open(path).read().strip() if os.path.exists(path) else ""
macs = sorted({read(path).lower() for path in glob.glob(os.path.join(sysfs, "class", "net", "*", "address"))
               if not path.split("/")[-2] == "lo"} - {"00:00:00:00:00:00", ""})
interfaces = []
for net in sorted(glob.glob(os.path.join(sysfs, "class", "net", "*"))):
    if os.path.basename(net) == "lo" or not read(os.path.join(net, "address")):
        continue
    interfaces.append({
        "name": os.path.basename(net),
        "macAddress": read(os.path.join(net, "address")).lower(),
        "wireless": os.path.exists(os.path.join(net, "wireless")) or os.path.exists(os.path.join(net, "phy80211")),
        "carrier": read(os.path.join(net, "carrier")) == "1",
    })
dmi = lambda name: read(os.path.join(sysfs, "class", "dmi", "id", name))
print(json.dumps({
    "environment": {"installer": os.path.isdir("/run/install"), "kernel": platform.release()},
    "machine": {"vendor": dmi("sys_vendor"), "model": dmi("product_name"), "serial": dmi("product_serial")},
    "macAddresses": macs,
    "interfaces": interfaces,
    "selection": json.loads(selection),
    "plan": {"planDigest": digest(os.path.join(plan_dir, "plan.json")),
             "artifacts": {name: digest(path) for name, path in files.items()}},
}, sort_keys=True))
PY
}

# part_of <disk> <n>: the device of partition n of a disk (nvme0n1p1, sda1).
part_of() {
  case "$1" in
    *[0-9]) echo "${1}p$2" ;;
    *) echo "$1$2" ;;
  esac
}

# The authorized_keys line of the one-time commissioning key of the installed system: the authority address only,
# the forced command of commission.sh only, and the expiry of the plan.
commissioning_key_line() {
  local plan=$1 expiry
  expiry=$(python3 -c 'import sys; print(sys.argv[1][:19].replace("-", "").replace(":", "").replace("T", "") + "Z")' \
    "$(json_get "$plan" expiresAt)")
  printf 'restrict,from="%s",expiry-time="%s",command="%s" %s underpost:commissioning\n' \
    "$(json_get "$plan" authority.address)" "$expiry" "$COMMISSION_PATH" "$(json_get "$plan" commissioning.publicKey)"
}

# set_logins <target>: gives each `<user>:<SHA-512 crypt hash>` of stdin its password. The system provider made the
# accounts of the policy with their privileges: a user it did not make gets an account with none.
set_logins() {
  local target=$1 user hash
  while IFS=: read -r user hash; do
    [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$user" != root && "$hash" == \$6\$* ]] || return 3
    chroot "$target" id "$user" > /dev/null 2>&1 || chroot "$target" useradd -m "$user" || return
    chroot "$target" usermod -p "$hash" "$user" || return
  done
}

# partition_disk <disk> <uefi|bios>: a new GPT with the boot partition of the firmware, /boot and the root. sfdisk wipes
# the old signatures at each new partition before the kernel reads the table: LVM finds no volume of an old install.
partition_disk() {
  local first='size=600M, type=U, name="EFI System"'
  [ "$2" = uefi ] || first='size=2M, type=21686148-6449-6E6F-744E-656564454649, name="BIOS boot"'
  printf '%s\n' 'label: gpt' "$first" 'size=1024M, type=L, name=boot' 'type=L, name=root' |
    sfdisk --wipe always --wipe-partitions always "$1"
}

# install_failed <line>: reports the last output of the step that failed, which names the reason.
install_failed() {
  progress failed "the installer stopped at line $1: $(tail -n 1 "$KS_LOG" | tr -d '\r' | cut -c1-200)"
  if mountpoint -q "$TARGET"; then umount -R "$TARGET" 2> /dev/null || true; fi
}

# The installer: the selected disk, the signed Rocky packages, the system provider of the plan in the chroot, the
# commissioning access, the bootloader and the evidence with its proof of the boot medium. It reboots only on the
# request of the controller.
install_main() {
  set -Eeuo pipefail
  trap 'install_failed "$LINENO"' ERR
  local plan="$PLAN_DIR/plan.json" problems device disk fw boot_part root_part
  local efi_part='' old_parts
  device=$(cat "$UNDERPOST_RUN/install.device" 2> /dev/null || true)
  [ -n "$device" ] || { progress failed "no selected install disk"; return 3; }
  disk=$(readlink -f "$device")
  if [ -d "$SYS/firmware/efi" ]; then fw=uefi; else fw=bios; fi
  old_parts=$(lsblk -nro PARTUUID "$disk" 2> /dev/null | grep -v '^$' | tr 'A-F' 'a-f' || true)
  # The last check before the first write: the plan, the machine and the disk selection, read again.
  problems=$(write_problems "$PLAN_DIR" "$device")
  [ -z "$problems" ] || { progress failed "$(head -n 1 <<< "$problems")"; return 3; }
  progress installing "partitioning $disk ($fw)"
  {
    partition_disk "$disk" "$fw"
    partprobe "$disk"
  } >> "$KS_LOG" 2>&1
  udevadm settle
  [ "$fw" = bios ] || efi_part=$(part_of "$disk" 1)
  boot_part=$(part_of "$disk" 2)
  root_part=$(part_of "$disk" 3)
  [ -z "$efi_part" ] || mkfs.vfat -F32 "$efi_part" >> "$KS_LOG" 2>&1
  mkfs.xfs -f "$boot_part" >> "$KS_LOG" 2>&1
  mkfs.xfs -f "$root_part" >> "$KS_LOG" 2>&1
  mkdir -p "$TARGET"
  mount "$root_part" "$TARGET"
  mkdir -p "$TARGET/boot"
  mount "$boot_part" "$TARGET/boot"
  if [ -n "$efi_part" ]; then
    mkdir -p "$TARGET/boot/efi"
    mount "$efi_part" "$TARGET/boot/efi"
  fi

  progress installing "checking the release key"
  local repos="$UNDERPOST_RUN/repos" key fingerprint
  make_dir 700 "$repos"
  key="$repos/release.key"
  curl --proto '=https' --tlsv1.2 -fsSL -o "$key" "$(json_get "$plan" spec.os.gpgKey.url)"
  fingerprint=$(gpg_fingerprint "$key")
  [ "$fingerprint" = "$(json_get "$plan" spec.os.gpgKey.fingerprint)" ] ||
    { progress failed "the release key is $fingerprint, not the key of the plan"; return 3; }
  {
    printf '[baseos]\nname=BaseOS\nbaseurl=%s\ngpgcheck=1\nrepo_gpgcheck=0\ngpgkey=file://%s\n\n' \
      "$(json_get "$plan" spec.os.repositories.baseos)" "$key"
    printf '[appstream]\nname=AppStream\nbaseurl=%s\ngpgcheck=1\nrepo_gpgcheck=0\ngpgkey=file://%s\n' \
      "$(json_get "$plan" spec.os.repositories.appstream)" "$key"
  } > "$repos/rocky.repo"
  rpm --root "$TARGET" --initdb
  rpm --root "$TARGET" --import "$key"
  # kernel-install takes /etc/kernel/cmdline, else the command line of this installer.
  make_dir 755 "$TARGET/etc/kernel" "$TARGET/etc/default"
  echo "root=UUID=$(blkid -s UUID -o value "$root_part") ro" > "$TARGET/etc/kernel/cmdline"
  printf '%s\n' 'GRUB_TIMEOUT=5' 'GRUB_DEFAULT=saved' 'GRUB_DISABLE_SUBMENU=true' 'GRUB_TERMINAL_OUTPUT="console"' \
    'GRUB_CMDLINE_LINUX="ro"' 'GRUB_DISABLE_RECOVERY="true"' 'GRUB_ENABLE_BLSCFG=true' > "$TARGET/etc/default/grub"

  progress installing "signed packages: reading the repositories"
  local dnf=(dnf -y --installroot="$TARGET" --releasever="$(json_get "$plan" spec.os.release)"
    --setopt=reposdir="$repos" --setopt=gpgcheck=1 --setopt=localpkg_gpgcheck=1 --setopt=install_weak_deps=False)
  local modules=() packages=() boot=(grub2-pc) stream efi_arch=x64
  mapfile -t modules < <(json_get "$plan" spec.system.modules)
  mapfile -t packages < <(json_get "$plan" spec.system.packages)
  [ "$(uname -m)" = x86_64 ] || efi_arch=aa64
  [ "$fw" = bios ] || boot=("grub2-efi-$efi_arch" "shim-$efi_arch" efibootmgr)
  {
    trap - ERR
    export PYTHONUNBUFFERED=1
    for stream in "${modules[@]}"; do "${dnf[@]}" module enable "$stream"; done
    "${dnf[@]}" install @core kernel grub2-tools dracut-config-generic rocky-release nodejs npm \
      "${packages[@]}" "${boot[@]}"
  } 2>&1 | report_output "signed packages"

  {
    echo "UUID=$(blkid -s UUID -o value "$root_part") / xfs defaults 0 0"
    echo "UUID=$(blkid -s UUID -o value "$boot_part") /boot xfs defaults 0 0"
    [ -z "$efi_part" ] || echo "UUID=$(blkid -s UUID -o value "$efi_part") /boot/efi vfat umask=0077,shortname=winnt 0 2"
  } > "$TARGET/etc/fstab"
  local mount_point
  for mount_point in dev proc sys run; do mount --bind "/$mount_point" "$TARGET/$mount_point"; done
  cp -f /etc/resolv.conf "$TARGET/etc/resolv.conf" 2> /dev/null || true

  progress installing "system provider"
  put_file 700 "$PLAN_DIR/system.sh" "$TARGET/root/underpost-system.sh"
  chroot "$TARGET" /bin/bash /root/underpost-system.sh >> "$KS_LOG" 2>&1
  rm -f "$TARGET/root/underpost-system.sh"

  progress installing "commissioning access"
  make_dir 755 "$TARGET/etc/underpost" "$TARGET/usr/local/libexec/underpost"
  make_dir 700 "$TARGET/etc/underpost/commissioning" "$TARGET/root/.ssh"
  put_file 600 "$plan" "$TARGET/etc/underpost/commissioning/plan.json"
  sha256_of "$plan" > "$TARGET/etc/underpost/commissioning/plan.digest"
  put_file 755 "$PLAN_DIR/commission.sh" "$TARGET$COMMISSION_PATH"
  commissioning_key_line "$plan" > "$TARGET/root/.ssh/authorized_keys"
  chmod 600 "$TARGET/root/.ssh/authorized_keys"
  chroot "$TARGET" passwd -l root >> "$KS_LOG" 2>&1
  # Only the boot medium holds the token that opens the logins of the plan.
  openssl enc -d -aes-256-cbc -pbkdf2 -a -pass "file:$UNDERPOST_RUN/boot_token" -in "$PLAN_DIR/console" |
    set_logins "$TARGET" || { progress failed "the console logins of the plan are malformed"; return 3; }

  progress installing "initramfs"
  local kernel boot_rc=0 entry='' stale new_part
  kernel=$(find "$TARGET/lib/modules" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort -V | tail -n 1)
  chroot "$TARGET" dracut -f "/boot/initramfs-$kernel.img" "$kernel" 2>&1 | report_output initramfs
  progress installing "bootloader"
  if [ "$fw" = uefi ]; then
    chroot "$TARGET" grub2-mkconfig -o /boot/grub2/grub.cfg >> "$KS_LOG" 2>&1
    chroot "$TARGET" grub2-mkconfig -o /boot/efi/EFI/rocky/grub.cfg >> "$KS_LOG" 2>&1
    # Only the entries of the partitions this install wiped go: every other firmware entry stays.
    for stale in $(chroot "$TARGET" efibootmgr -v | boot_entries_of "$old_parts"); do
      chroot "$TARGET" efibootmgr -b "$stale" -B >> "$KS_LOG" 2>&1
    done
    chroot "$TARGET" efibootmgr -c -d "$disk" -p 1 -L "Rocky Linux" -l "\\EFI\\rocky\\shim$efi_arch.efi" >> "$KS_LOG" 2>&1 || boot_rc=$?
    new_part=$(blkid -s PARTUUID -o value "$efi_part" | tr 'A-F' 'a-f')
    entry=$(chroot "$TARGET" efibootmgr -v | boot_entries_of "$new_part" | head -n 1)
    [ -n "$entry" ] || { progress failed "the firmware holds no boot entry of the new EFI partition"; return 1; }
    chroot "$TARGET" efibootmgr -n "$entry" >> "$KS_LOG" 2>&1
  else
    chroot "$TARGET" grub2-install --target=i386-pc "$disk" >> "$KS_LOG" 2>&1 || boot_rc=$?
    chroot "$TARGET" grub2-mkconfig -o /boot/grub2/grub.cfg >> "$KS_LOG" 2>&1
  fi
  [ "$boot_rc" = 0 ] || { progress failed "the bootloader install exited $boot_rc"; return 1; }
  # lsblk nests the partitions in the disk only with the NAME column.
  lsblk -J -o NAME,PARTLABEL,FSTYPE "$disk" > "$UNDERPOST_RUN/layout.json"

  progress installing "evidence"
  rpm --root "$TARGET" -qa --qf '%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}\n' | sort > "$UNDERPOST_RUN/packages.txt"
  python3 - "$TARGET" "$disk" "$fw" "$fingerprint" "$kernel" "$UNDERPOST_RUN/packages.txt" \
    "$(chroot "$TARGET" node --version)" "$(sha256_of "$plan")" "$device" "$entry" \
    "$UNDERPOST_RUN/layout.json" "$UNDERPOST_RUN/boot_token" "$UNDERPOST_RUN/ssh_host_ed25519_key.pub" \
    > "$UNDERPOST_RUN/evidence.json.next" << 'PY'
import glob, hashlib, hmac, json, os, sys

target, disk, firmware, fingerprint, kernel, packages, node, plan, device, entry, layout, token, ephemeral = sys.argv[1:14]
children = (json.load(open(layout))["blockdevices"][0].get("children") or [])
release = dict(line.split("=", 1) for line in open(f"{target}/etc/os-release").read().splitlines() if "=" in line)
options = sorted({line.split(None, 1)[1].strip() for path in glob.glob(f"{target}/boot/loader/entries/*.conf")
                  for line in open(path) if line.startswith("options ")})
keys = sorted(" ".join(open(path).read().split()[:2]) for path in glob.glob(f"{target}/etc/ssh/ssh_host_*_key.pub"))
listing = open(packages, "rb").read()
# Only the boot medium holds the token: the proof binds this environment and the installed host keys to it.
message = "\n".join(["underpost-commissioning-proof", plan, " ".join(open(ephemeral).read().split()[:2])] + keys)
print(json.dumps({
    "planDigest": plan,
    "proof": hmac.new(bytes.fromhex(open(token).read().strip()), message.encode(), hashlib.sha256).hexdigest(),
    "layout": {"partitions": [{"name": part.get("partlabel") or "", "fstype": part.get("fstype") or ""} for part in children]},
    "bootloader": {"entry": entry, "installed": True},
    "disk": {"device": disk, "byId": device,
             "sizeBytes": int(open(f"/sys/block/{os.path.basename(disk)}/size").read()) * 512},
    "firmware": firmware,
    "os": {"id": release.get("ID", "").strip('"'), "versionId": release.get("VERSION_ID", "").strip('"')},
    "releaseKey": fingerprint,
    "kernel": kernel,
    "kernelOptions": options,
    "node": node,
    "packages": {"count": len(listing.splitlines()), "sha256": hashlib.sha256(listing).hexdigest()},
    "hostKeys": keys,
}, sort_keys=True))
PY
  mv -f "$UNDERPOST_RUN/evidence.json.next" "$UNDERPOST_RUN/evidence.json"
  for mount_point in run sys proc dev; do umount -l "$TARGET/$mount_point" 2> /dev/null || true; done
  umount -R "$TARGET"
  touch "$UNDERPOST_RUN/installed"
  progress installed "Rocky is on $disk: the controller reads the evidence, then asks for the reboot"
}

# boot_entries_of <partuuids>: the firmware boot entries of `efibootmgr -v` on stdin whose path names one of the
# partition UUIDs, one per line.
boot_entries_of() {
  python3 -c '
import re, sys
wanted = set(sys.argv[1].lower().split())
for line in sys.stdin:
    entry = re.match(r"Boot([0-9A-Fa-f]{4})", line)
    part = re.search(r"HD\([0-9]+,GPT,([0-9A-Fa-f-]{36})", line)
    if entry and part and part.group(1).lower() in wanted:
        print(entry.group(1))
' "$1"
}

# install <by-id name>: starts the installer on the disk the controller names, after every check of the plan, the
# machine and the disk selection.
start_install() {
  local device=${1:-} problems
  [ -f "$PLAN_DIR/plan.verified" ] || { refuse "the plan of this boot is not verified"; return; }
  if [ ! -e "$UNDERPOST_RUN/install.started" ]; then
    problems=$(write_problems "$PLAN_DIR" "$device")
    [ -z "$problems" ] || { refuse "$(tr '\n' ';' <<< "$problems")"; return; }
    printf '%s\n' "$device" > "$UNDERPOST_RUN/install.device"
    touch "$UNDERPOST_RUN/install.started"
    # The controller reads the progress as soon as this request ends.
    progress installing "starting the install on $device"
    setsid bash -c ". '$UNDERPOST_RUN/env'; . '$UNDERPOST_RUN/lib.sh'; install_main" \
      >> "$UNDERPOST_RUN/install.log" 2>&1 < /dev/null &
  fi
  echo '{"started":true}'
}

# mount_medium: the commissioning medium, read-only, at $MEDIUM. Exit 3 when this boot has no medium.
mount_medium() {
  [ ! -f "$MEDIUM/ks.cfg" ] || return 0
  local device
  device=$(blkid -L "$MEDIUM_LABEL" 2> /dev/null) || return 3
  make_dir 700 "$MEDIUM"
  mount -o ro "$device" "$MEDIUM" && [ -f "$MEDIUM/ks.cfg" ]
}

# load_plan [<plan id>]: the plan directory of this boot into $PLAN_DIR, verified on this machine. The files come from
# the medium, else from $PLAN_BASE_URL/<plan id> of the controller: HTTP is transport only. Exit 3 with the reasons.
load_plan() {
  local name problems
  rm -rf "$PLAN_DIR"
  make_dir 700 "$PLAN_DIR"
  for name in plan.json plan.json.sig system.sh commission.sh console; do
    if [ -d "$MEDIUM/underpost" ]; then
      [ ! -f "$MEDIUM/underpost/$name" ] || put_file 600 "$MEDIUM/underpost/$name" "$PLAN_DIR/$name"
    elif [ -n "${1:-}" ]; then
      curl -fsS --max-time 120 -o "$PLAN_DIR/$name" "$PLAN_BASE_URL/$1/$name" 2> /dev/null || rm -f "$PLAN_DIR/$name"
      [ ! -f "$PLAN_DIR/$name" ] || chmod 600 "$PLAN_DIR/$name"
    fi
  done
  problems=$(plan_problems "$PLAN_DIR")
  [ -z "$problems" ] || { printf '%s\n' "$problems"; return 3; }
  touch "$PLAN_DIR/plan.verified"
}

# The forced command of the controller key in the ephemeral environment.
ephemeral_main() {
  case "${1:-}" in
    inventory) inventory_json ;;
    install) start_install "${2:-}" ;;
    progress) cat "$UNDERPOST_RUN/progress.json" 2> /dev/null || echo '{"stage":"waiting"}' ;;
    evidence)
      [ -f "$UNDERPOST_RUN/installed" ] || { refuse "the install has no evidence yet"; return; }
      cat "$UNDERPOST_RUN/evidence.json"
      ;;
    reboot)
      [ -f "$UNDERPOST_RUN/installed" ] || { refuse "nothing is installed: no reboot"; return; }
      touch "$UNDERPOST_RUN/rebooting"
      (sleep 2 && { systemctl reboot || reboot -f; }) > /dev/null 2>&1 &
      echo '{"rebooting":true}'
      ;;
    *) refuse "unknown request '${1:-}'" ;;
  esac
}
