# shellcheck shell=bash
# The pre-pivot hook of a Rocky commissioning boot over iPXE: dracut sources it after it mounts the installer image
# and before it runs a file of that image. The boot medium names the SHA-256 of the image on the kernel command line
# (underpost.stage2); an image with another digest stops the boot. The initramfs of the boot ISO holds bash, cat, curl
# and python3, and no sha256sum. The controller gets the result as a status, for its log only.
underpost_stage2_check() {
  local expected='' status='' result=failed detail argument backing image
  local -a arguments images=()
  read -r -a arguments < /proc/cmdline
  for argument in "${arguments[@]}"; do
    case "$argument" in
      underpost.stage2=*) expected=${argument#underpost.stage2=} ;;
      inst.stage2=*/stage2) status=${argument#inst.stage2=} status=${status%/stage2}/status ;;
    esac
  done
  for backing in /sys/block/loop*/loop/backing_file; do
    [ -f "$backing" ] || continue
    image=$(cat "$backing")
    # The root file system inside the image is a file of the mounted image, never the downloaded image itself.
    case "$image" in /run/initramfs/squashfs/*) continue ;; esac
    [ ! -f "$image" ] || images+=("$image")
  done
  detail="no installer image of this boot has the SHA-256 ${expected:-that the boot medium names}"
  if python3 -c '
import hashlib, sys
def digest(path):
    value = hashlib.sha256()
    with open(path, "rb") as image:
        for block in iter(lambda: image.read(1 << 20), b""):
            value.update(block)
    return value.hexdigest()
sys.exit(0 if sys.argv[1] in map(digest, sys.argv[2:]) else 1)
' "$expected" "${images[@]}"; then
    result=installer-image-verified detail="the installer image has the SHA-256 $expected"
  fi
  [ -z "$status" ] || curl -fsS --max-time 5 -o /dev/null -H 'content-type: application/json' \
    --data-binary "{\"stage\":\"$result\",\"detail\":\"$detail\"}" "$status" || true
  [ "$result" != failed ] || die "underpost: $detail"
}
underpost_stage2_check
