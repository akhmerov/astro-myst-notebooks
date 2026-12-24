"""Prepare reproducible project archives for a staged Xeus environment."""

import gzip
import hashlib
import json
import os
import shutil
import sys
import tarfile
from pathlib import Path, PurePosixPath
from stat import S_IMODE
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from empack.pack import add_tarfile_to_env_meta


class HashedFile:
    def __init__(self, file):
        self.file = file
        self.hash = hashlib.sha256()

    def read(self, size):
        content = self.file.read(size)
        self.hash.update(content)
        return content


def normalize_wheel(wheel):
    normalized = wheel.with_suffix(".canonical")
    with ZipFile(wheel) as original, ZipFile(normalized, "w") as archive:
        for entry in sorted(original.infolist(), key=lambda entry: entry.filename):
            info = ZipInfo(entry.filename)
            info.external_attr = entry.external_attr
            info.create_system = entry.create_system
            archive.writestr(info, original.read(entry), compress_type=ZIP_DEFLATED)
    normalized.replace(wheel)


def pack_mount(output, mount):
    source = Path(mount["source"])
    target = PurePosixPath(mount["target"].lstrip("/"))
    directory = source.is_dir()
    with (
        output.open("wb") as stream,
        gzip.GzipFile(filename="", fileobj=stream, mode="wb", mtime=0) as compressed,
        tarfile.open(fileobj=compressed, mode="w") as archive,
    ):
        for file in mount["files"]:
            relative = Path(file["path"])
            path = source / relative if directory else source
            if not path.is_file() or path.is_symlink():
                raise ValueError(f"Browser mount no longer a regular file: {path}")
            with path.open("rb") as content:
                stat = os.fstat(content.fileno())
                info = tarfile.TarInfo(str(target / relative.as_posix()))
                info.size = stat.st_size
                info.mode = S_IMODE(stat.st_mode)
                reader = HashedFile(content)
                archive.addfile(info, reader)
                if reader.hash.hexdigest() != file["sha256"]:
                    raise ValueError(f"Browser mount changed while packaging: {path}")


def add_mounts(xeus, plan):
    with plan.open(encoding="utf-8") as file:
        mounts = json.load(file)
    with (xeus / "kernels.json").open(encoding="utf-8") as file:
        names = {kernel["env_name"] for kernel in json.load(file)}
    manifests = [xeus / name / "empack_env_meta.json" for name in sorted(names)]
    if not manifests:
        raise ValueError(f"No Xeus environment metadata found for browser mounts in {xeus}")
    for index, mount in enumerate(mounts):
        archive = plan.parent / f"astro-mount-{index}.tar.gz"
        pack_mount(archive, mount)
        for manifest in manifests:
            packages = manifest.parent / "kernel_packages"
            destination = packages / archive.name
            with archive.open("rb") as source, destination.open("xb") as target:
                shutil.copyfileobj(source, target)
            # The helper uses the filename in the manifest. Xeus reads the
            # resulting entry from kernel_packages beside the manifest.
            add_tarfile_to_env_meta(manifest, manifest.parent / archive.name)
        archive.unlink()


if __name__ == "__main__":
    if sys.argv[1] == "--normalize-wheel":
        normalize_wheel(Path(sys.argv[2]))
    else:
        add_mounts(Path(sys.argv[1]), Path(sys.argv[2]))
