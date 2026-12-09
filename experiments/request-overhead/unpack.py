"""Extract regular files/directories only, into a fresh directory, without archive links."""
import pathlib
import sys
import tarfile

archive, target = map(pathlib.Path, sys.argv[1:])
target.mkdir(exist_ok=False)
with tarfile.open(archive) as tf:
    for member in tf:
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or '\\' in member.name:
            raise ValueError('Unsafe archive path')
        dest = target.joinpath(*path.parts)
        if member.isdir():
            dest.mkdir(parents=True, exist_ok=True)
        elif member.isfile():
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tf.extractfile(member) as src, dest.open('xb') as dst:
                import shutil
                shutil.copyfileobj(src, dst)
        else:
            raise ValueError('Archive links and special files are not allowed')
