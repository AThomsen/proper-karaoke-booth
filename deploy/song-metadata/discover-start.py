#!/usr/bin/python3
"""Fixed Discover startup custody adapter. Never logs a credential."""
import json
import os
import re
import stat
import sys
import uuid

NAME = 'catalog-reader-token'
RUNTIME = '/run/tpv-discover-refresh'
EXECUTABLE = '/opt/tpv-discover-refresh/node'
ARGV = [EXECUTABLE, '--max-old-space-size=768', '/opt/tpv-discover-refresh/discover-refresh.mjs', '/etc/tpv-discover-refresh/config.json']
TOKEN = re.compile(r'[A-Za-z0-9._~-]{32,256}', re.ASCII)

class CustodyError(Exception):
    pass

def identity(value):
    return (value.st_dev, value.st_ino, value.st_mode, value.st_uid, value.st_gid, value.st_nlink)

def file_identity(value):
    return identity(value) + (value.st_size, value.st_mtime_ns, value.st_ctime_ns)

def directory(path, uid, private=False):
    if not isinstance(path, str) or not path.startswith('/') or path != os.path.normpath(path) or len(path) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in path):
        raise CustodyError()
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.split('/')[1:]:
            if not part:
                raise CustodyError()
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            value = os.fstat(fd)
            if not stat.S_ISDIR(value.st_mode) or value.st_uid not in (0, uid) or value.st_mode & 0o022:
                raise CustodyError()
        value = os.fstat(fd)
        if private and (value.st_uid != uid or stat.S_IMODE(value.st_mode) != 0o700):
            raise CustodyError()
        return fd
    except BaseException:
        os.close(fd)
        raise

def same_directory(path, fd, uid, private=False):
    check = directory(path, uid, private)
    try:
        if identity(os.fstat(check)) != identity(os.fstat(fd)):
            raise CustodyError()
    finally:
        os.close(check)

def source_safe(value, uid):
    if not stat.S_ISREG(value.st_mode) or value.st_nlink != 1 or value.st_uid not in (0, uid) or value.st_mode & 0o137 or not 1 <= value.st_size <= 512:
        raise CustodyError()

def copy_credential(source_directory, runtime_directory):
    """Tests may supply owned fixture directories; main exposes no path override."""
    uid = os.getuid()
    source = directory(source_directory, uid)
    runtime = None
    opened = None
    pending_fd = None
    pending = None
    try:
        runtime = directory(runtime_directory, uid, True)
        before = os.stat(NAME, dir_fd=source, follow_symlinks=False)
        source_safe(before, uid)
        opened = os.open(NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
        if file_identity(os.fstat(opened)) != file_identity(before):
            raise CustodyError()
        content = bytearray()
        while len(content) < 513:
            part = os.read(opened, 513 - len(content))
            if not part:
                break
            content.extend(part)
        after = os.fstat(opened)
        named = os.stat(NAME, dir_fd=source, follow_symlinks=False)
        if len(content) != before.st_size or len(content) > 512 or file_identity(after) != file_identity(before) or file_identity(named) != file_identity(before):
            raise CustodyError()
        source_safe(after, uid)
        value = bytes(content).decode('utf-8', 'strict').strip(' \t\r\n')
        if TOKEN.fullmatch(value) is None:
            raise CustodyError()
        encoded = value.encode('ascii')
        same_directory(source_directory, source, uid)
        same_directory(runtime_directory, runtime, uid, True)
        try:
            prior = os.stat(NAME, dir_fd=runtime, follow_symlinks=False)
        except FileNotFoundError:
            prior = None
        if prior is not None and (not stat.S_ISREG(prior.st_mode) or prior.st_nlink != 1 or prior.st_uid != uid or stat.S_IMODE(prior.st_mode) != 0o400):
            raise CustodyError()
        pending = '.catalog-reader-token-' + uuid.uuid4().hex + '.tmp'
        pending_fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o400, dir_fd=runtime)
        os.fchmod(pending_fd, 0o400)
        wrote = 0
        while wrote < len(encoded):
            amount = os.write(pending_fd, encoded[wrote:])
            if amount < 1:
                raise CustodyError()
            wrote += amount
        output = os.fstat(pending_fd)
        if not stat.S_ISREG(output.st_mode) or output.st_nlink != 1 or output.st_uid != uid or stat.S_IMODE(output.st_mode) != 0o400 or output.st_size != len(encoded):
            raise CustodyError()
        os.fsync(pending_fd)
        same_directory(runtime_directory, runtime, uid, True)
        current = os.stat(NAME, dir_fd=source, follow_symlinks=False)
        if file_identity(current) != file_identity(before):
            raise CustodyError()
        try:
            destination = os.stat(NAME, dir_fd=runtime, follow_symlinks=False)
        except FileNotFoundError:
            destination = None
        if (prior is None) != (destination is None) or prior is not None and file_identity(prior) != file_identity(destination):
            raise CustodyError()
        os.rename(pending, NAME, src_dir_fd=runtime, dst_dir_fd=runtime)
        pending = None
        os.fsync(runtime)
        final = os.stat(NAME, dir_fd=runtime, follow_symlinks=False)
        if file_identity(final) != file_identity(os.fstat(pending_fd)):
            raise CustodyError()
        same_directory(runtime_directory, runtime, uid, True)
        return {'ok': True, 'uid': uid, 'mode': '0400'}
    finally:
        if pending_fd is not None:
            os.close(pending_fd)
        if pending is not None and runtime is not None:
            try:
                os.unlink(pending, dir_fd=runtime)
            except FileNotFoundError:
                pass
        if opened is not None:
            os.close(opened)
        if runtime is not None:
            os.close(runtime)
        os.close(source)

def main():
    if sys.argv[1:] not in ([], ['--check']):
        raise CustodyError()
    if os.environ.get('RUNTIME_DIRECTORY') != RUNTIME:
        raise CustodyError()
    source = os.environ.get('CREDENTIALS_DIRECTORY')
    result = copy_credential(source, RUNTIME)
    if sys.argv[1:] == ['--check']:
        print(json.dumps(result, separators=(',', ':')))
        return
    environment = os.environ.copy()
    environment['CREDENTIALS_DIRECTORY'] = RUNTIME
    os.execve(EXECUTABLE, ARGV, environment)

if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('{"ok":false,"code":"CREDENTIAL_START_UNAVAILABLE"}', file=sys.stderr)
        sys.exit(1)
