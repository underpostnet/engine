"""Downloads the pinned artifacts of the LAMP image and verifies them.

Usage: python3 -I fetch-artifacts.py <artifacts.json> <output directory>

Each artifact must match its pinned SHA-256 and the digest its publisher publishes. Where the publisher serves the
digest file, it is read again and must equal the recorded digest. Each plugin file must match the per-file SHA-256
of the WordPress plugin directory. Any mismatch stops the build.
"""

import hashlib
import json
import os
import sys
import time
import urllib.request
import zipfile


def download(url, path, attempts=5):
    for attempt in range(1, attempts + 1):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "underpost-image-build"})
            with urllib.request.urlopen(request, timeout=120) as response, open(path + ".part", "wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
            os.replace(path + ".part", path)
            return
        except OSError as error:
            if attempt == attempts:
                raise SystemExit(f"{url}: {error}")
            time.sleep(5 * attempt)


def read_text(url):
    request = urllib.request.Request(url, headers={"User-Agent": "underpost-image-build"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read().decode()


def digest(path, algorithm):
    hasher = hashlib.new(algorithm)
    with open(path, "rb") as source:
        while chunk := source.read(1 << 20):
            hasher.update(chunk)
    return hasher.hexdigest()


def fail(message):
    raise SystemExit(f"[fetch-artifacts] {message}")


def verify_artifact(name, artifact, path):
    if digest(path, "sha256") != artifact["sha256"]:
        fail(f"{name}: the SHA-256 does not match the pin")
    upstream = artifact["upstream"]
    algorithms = [key for key in upstream if key != "source"]
    if not algorithms:
        fail(f"{name}: no published digest is recorded")
    for algorithm in algorithms:
        if digest(path, algorithm) != upstream[algorithm]:
            fail(f"{name}: the {algorithm} does not match the published digest")
        if upstream["source"].endswith("." + algorithm):
            published = read_text(upstream["source"]).split()[0].strip()
            if published != upstream[algorithm]:
                fail(f"{name}: the publisher now serves another {algorithm}")


def verify_plugin(plugin, path):
    slug, version = plugin["slug"], plugin["version"]
    if digest(path, "sha256") != plugin["sha256"]:
        fail(f"{slug} {version}: the SHA-256 does not match the pin")
    url = f"https://downloads.wordpress.org/plugin-checksums/{slug}/{version}.json"
    files = json.loads(read_text(url))["files"]
    seen = set()
    with zipfile.ZipFile(path) as archive:
        for entry in archive.infolist():
            if entry.is_dir():
                continue
            prefix, _, name = entry.filename.partition("/")
            if prefix != slug or name not in files:
                fail(f"{slug} {version}: {entry.filename} is not in the published file list")
            expected = files[name]["sha256"]
            expected = expected if isinstance(expected, list) else [expected]
            if hashlib.sha256(archive.read(entry)).hexdigest() not in expected:
                fail(f"{slug} {version}: {name} does not match its published SHA-256")
            seen.add(name)
    missing = sorted(set(files) - seen)
    if missing:
        fail(f"{slug} {version}: {len(missing)} published file(s) are missing")


def main(manifest_path, output):
    manifest = json.load(open(manifest_path))
    os.makedirs(os.path.join(output, "plugins"), exist_ok=True)
    record = []
    for name, artifact in sorted(manifest["files"].items()):
        path = os.path.join(output, artifact["file"])
        download(artifact["url"], path)
        verify_artifact(name, artifact, path)
        record.append({"path": os.path.relpath(path, output), "sha256": artifact["sha256"]})
    for plugin in manifest.get("wordpressPlugins", []):
        path = os.path.join(output, "plugins", f"{plugin['slug']}.{plugin['version']}.zip")
        download(f"https://downloads.wordpress.org/plugin/{plugin['slug']}.{plugin['version']}.zip", path)
        verify_plugin(plugin, path)
        record.append({"path": os.path.relpath(path, output), "sha256": plugin["sha256"]})
    with open(os.path.join(output, "artifacts-verified.json"), "w") as out:
        json.dump({"files": record}, out, indent=2)
    print(f"[fetch-artifacts] {len(record)} artifact(s) verified")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        fail("usage: fetch-artifacts.py <artifacts.json> <output directory>")
    main(sys.argv[1], sys.argv[2])
