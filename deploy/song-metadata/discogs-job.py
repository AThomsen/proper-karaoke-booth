#!/usr/bin/python3
"""Managed offline Discogs extraction. Root supervises; only the worker parses XML.

No credential, network, database or public-publisher authority is given to the
child. All operator paths/commands are fixed or pinned in one protected config.
"""
import ctypes
import datetime
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import resource
import selectors
import signal
import stat
import subprocess
import sys
import time
import uuid

CONFIG = '/etc/tpv-discogs-extract/config.json'
STATE = '/var/lib/tpv-discogs-extract'
MOUNT = '/mnt/TPV-App-Storage'
NODE = '/opt/tpv-discover-refresh/node'
EXTRACTOR = '/opt/tpv-discogs-extract/discogs-bulk.mjs'
WORKER = 'tpv-discogs-extract'
EVIDENCE_GROUP = 'tpv-discover-refresh'
GIB = 1024 ** 3
MIB = 1024 ** 2
MAX_SECONDS = 6 * 3600
MAX_JOB_BYTES = 256 * MIB
MAX_CATALOG_BYTES = 64 * MIB
MAX_EVIDENCE_BYTES = 128 * MIB
MAX_LOG_BYTES = 16 * MIB
GRACE_SECONDS = 25
SHA = re.compile(r'[a-f0-9]{64}', re.ASCII)
FAILURES = {'INVALID_ARGUMENTS', 'INVALID_PROVENANCE', 'INVALID_LIMITS', 'INVALID_CATALOG', 'INPUT_IO', 'INVALID_GZIP', 'INVALID_XML',
            'RESOURCE_LIMIT', 'PIN_MISMATCH', 'OUTPUT_EXISTS', 'OUTPUT_IO', 'ABORTED', 'INTERNAL'}
RESOURCES = {'catalog-entries', 'catalog-bytes', 'catalog-line', 'compressed-bytes', 'xml-bytes', 'xml-structure', 'xml-token', 'matched-release-ids', 'output-bytes'}
COUNTERS = {'compressedBytes', 'xmlBytes', 'observedReleases', 'eligibleReleases', 'matchedReleases', 'retainedGroups', 'maxRssKiB',
            'catalogEntries', 'catalogGroups', 'candidateGroups', 'ambiguousGroups', 'unknownGroups'}
DROP_CODES = {'ambiguous', 'capacity', 'invalid-release', 'oversized-release', 'not-single-track-single-artist', 'ambiguous-artist',
              'compilation', 'subtracks', 'invalid-context-labels', 'oversized-field', 'duplicate-release-row', 'missing-context-labels', 'previously-suppressed-group'}

class JobError(Exception):
    def __init__(self, code): self.code = code; super().__init__(code)

def utc(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
def encoded(value): return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()
def digest(value): return hashlib.sha256(value).hexdigest()
def identity(value): return (value.st_dev, value.st_ino, value.st_mode, value.st_uid, value.st_gid, value.st_nlink)
def unchanged(a, b): return identity(a) == identity(b) and (a.st_size, a.st_mtime_ns, a.st_ctime_ns) == (b.st_size, b.st_mtime_ns, b.st_ctime_ns)
def integer(value, low, high): return type(value) is int and low <= value <= high

def canonical(path):
    if not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path or len(path) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in path): raise JobError('UNSAFE_PATH')
    return path

def protected_directory(path, owners=(0,), mode=None):
    canonical(path)
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.split('/')[1:]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = next_fd
            value = os.fstat(fd)
            if not stat.S_ISDIR(value.st_mode) or value.st_uid not in owners or value.st_mode & 0o022: raise JobError('UNSAFE_DIRECTORY')
        if mode is not None and stat.S_IMODE(os.fstat(fd).st_mode) != mode: raise JobError('UNSAFE_DIRECTORY')
        return fd
    except BaseException:
        os.close(fd); raise

def open_fixed(path, maximum, owners=(0,), expected_size=None):
    canonical(path); parent = protected_directory(os.path.dirname(path), tuple(set((0,) + tuple(owners))))
    try:
        name = os.path.basename(path); before = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid not in owners or before.st_mode & 0o022 or not 1 <= before.st_size <= maximum or expected_size is not None and before.st_size != expected_size: raise JobError('UNSAFE_FILE')
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        if not unchanged(before, os.fstat(fd)): os.close(fd); raise JobError('INPUT_DRIFT')
        return fd, before
    finally: os.close(parent)

def assert_file(path, fd, before):
    named = os.lstat(path)
    if not unchanged(before, os.fstat(fd)) or not unchanged(before, named) or os.path.realpath(path) != path: raise JobError('INPUT_DRIFT')

def read_small(path, maximum=8192):
    fd, before = open_fixed(path, maximum)
    try:
        data = os.read(fd, maximum + 1)
        if len(data) != before.st_size: raise JobError('INPUT_DRIFT')
        assert_file(path, fd, before)
        def pairs(values):
            result = {}
            for key, value in values:
                if key in result: raise JobError('DUPLICATE_JSON_FIELD')
                result[key] = value
            return result
        return json.loads(data.decode('utf-8', 'strict'), object_pairs_hook=pairs)
    finally: os.close(fd)

def parse_config(value):
    required = {'version', 'attempt', 'gzipFile', 'gzipSha256', 'gzipBytes', 'catalogFile', 'catalogSha256', 'catalogBytes', 'dumpDate', 'catalogRevision', 'mountUuid', 'nodeSha256', 'extractorSha256'}
    if not isinstance(value, dict) or set(value) - required - {'timeoutSeconds'} or required - set(value) or type(value['version']) is not int or value['version'] != 1 or not integer(value['attempt'], 1, 1000): raise JobError('INVALID_CONFIG')
    for key in ('gzipSha256', 'catalogSha256', 'nodeSha256', 'extractorSha256'):
        if not isinstance(value[key], str) or not SHA.fullmatch(value[key]): raise JobError('INVALID_CONFIG')
    for key in ('gzipFile', 'catalogFile'): canonical(value[key])
    if not value['gzipFile'].startswith(MOUNT + '/') or os.path.basename(value['gzipFile']) != value['gzipSha256'] + '.xml.gz' or value['catalogFile'] == value['gzipFile']: raise JobError('INVALID_CONFIG')
    if not integer(value['gzipBytes'], 1, 16 * GIB) or not integer(value['catalogBytes'], 1, MAX_CATALOG_BYTES): raise JobError('INVALID_CONFIG')
    if not isinstance(value['catalogRevision'], str) or not re.fullmatch(r'[1-9][0-9]{0,18}', value['catalogRevision']) or not isinstance(value['mountUuid'], str) or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', value['mountUuid']): raise JobError('INVALID_CONFIG')
    try:
        if datetime.date.fromisoformat(value['dumpDate']).isoformat() != value['dumpDate']: raise ValueError()
    except (ValueError, TypeError): raise JobError('INVALID_CONFIG')
    if not integer(value.get('timeoutSeconds', MAX_SECONDS), 1, MAX_SECONDS): raise JobError('INVALID_CONFIG')
    return value

def mount_guard(value):
    # Bind the *visible held FD* to its exact kernel mount ID. systemd may bind
    # this source read-only or stack mounts; that must not select a hidden mount.
    # The job only reads this volume. Host writability is a separate preflight.
    fd = protected_directory(MOUNT)
    try:
        with open('/proc/self/mountinfo', 'rb') as source: data = source.read(MIB + 1)
        if len(data) > MIB: raise JobError('MOUNT_UNAVAILABLE')
        with open('/proc/self/fdinfo/' + str(fd), 'rb') as source: fdinfo = source.read(65537)
        if len(fdinfo) > 65536: raise JobError('MOUNT_UNAVAILABLE')
        mount_ids = re.findall(br'^mnt_id:\s*([0-9]+)\s*$', fdinfo, re.MULTILINE)
        if len(mount_ids) != 1: raise JobError('MOUNT_UNAVAILABLE')
        matches = [line.decode().split() for line in data.splitlines() if line.split() and line.split()[0] == mount_ids[0]]
        if len(matches) != 1: raise JobError('MOUNT_UNAVAILABLE')
        parts = matches[0]; dash = parts.index('-')
        major, minor = (int(number) for number in parts[2].split(':'))
        if parts[3] != '/' or parts[4] != MOUNT or parts[dash + 1] != 'ext4' or not {'ro', 'rw'}.intersection(parts[5].split(',')) or os.fstat(fd).st_dev != os.makedev(major, minor): raise JobError('MOUNT_UNAVAILABLE')
        device = os.stat('/dev/disk/by-uuid/' + value['mountUuid'])
        if not stat.S_ISBLK(device.st_mode) or device.st_rdev != os.fstat(fd).st_dev: raise JobError('MOUNT_UNAVAILABLE')
        return fd
    except BaseException: os.close(fd); raise

def capacity():
    for path in (STATE, MOUNT, '/'):
        value = os.statvfs(path)
        if value.f_bavail * value.f_frsize < 5 * GIB + 512 * MIB: raise JobError('CAPACITY_HOLD')

def durable_json(directory, name, value):
    data = encoded(value)
    if len(data) > 65536: raise JobError('RECEIPT_LIMIT')
    pending = '.' + name + '-' + uuid.uuid4().hex + '.tmp'
    fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        view = memoryview(data)
        while view:
            size = os.write(fd, view)
            if size < 1: raise JobError('RECEIPT_IO')
            view = view[size:]
        os.fsync(fd)
        os.rename(pending, name, src_dir_fd=directory, dst_dir_fd=directory); os.fsync(directory)
    finally:
        os.close(fd)
        try: os.unlink(pending, dir_fd=directory)
        except FileNotFoundError: pass

def new_directory(parent, name, mode):
    os.mkdir(name, 0o700, dir_fd=parent)
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try: os.fchmod(fd, mode); os.fsync(fd); os.fsync(parent)
    finally: os.close(fd)

def lock_state():
    parent = protected_directory(STATE, mode=0o711)
    try:
        fd = os.open('extract.flock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=parent)
        value = os.fstat(fd); named = os.stat('extract.flock', dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(value.st_mode) or value.st_nlink != 1 or value.st_uid != 0 or stat.S_IMODE(value.st_mode) != 0o600 or value.st_size or identity(value) != identity(named): os.close(fd); raise JobError('UNSAFE_LOCK')
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: os.close(fd); raise JobError('BUSY')
        return parent, fd
    except BaseException: os.close(parent); raise

def file_hash(path, maximum, owners, expected=None, expected_size=None, deadline=None):
    fd, before = open_fixed(path, maximum, owners, expected_size)
    try:
        result = hashlib.sha256(); size = 0
        while True:
            if deadline and time.monotonic() >= deadline: raise JobError('TIMEOUT')
            data = os.read(fd, MIB)
            if not data: break
            size += len(data)
            if size > maximum: raise JobError('FILE_LIMIT')
            result.update(data)
        assert_file(path, fd, before)
        if size != before.st_size or expected is not None and result.hexdigest() != expected: raise JobError('INPUT_PIN_MISMATCH')
        return result.hexdigest(), size
    finally: os.close(fd)

def copy_catalog(value, work, worker, deadline):
    source, before = open_fixed(value['catalogFile'], MAX_CATALOG_BYTES, (0, worker.pw_uid), value['catalogBytes'])
    output = os.open('catalog.jsonl', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400, dir_fd=work)
    result = hashlib.sha256(); size = 0
    try:
        while True:
            if time.monotonic() >= deadline: raise JobError('TIMEOUT')
            data = os.read(source, MIB)
            if not data: break
            size += len(data)
            if size > value['catalogBytes']: raise JobError('INPUT_DRIFT')
            result.update(data)
            view = memoryview(data)
            while view: view = view[os.write(output, view):]
        assert_file(value['catalogFile'], source, before)
        if size != value['catalogBytes'] or result.hexdigest() != value['catalogSha256']: raise JobError('INPUT_PIN_MISMATCH')
        os.fchmod(output, 0o400); os.fchown(output, worker.pw_uid, worker.pw_gid); os.fsync(output); os.fsync(work)
    finally: os.close(source); os.close(output)

def safe_progress(value):
    if not isinstance(value, dict) or value.get('version') != 1 or value.get('source') != 'discogs-bulk' or value.get('phase') not in ('input', 'progress', 'verified', 'complete', 'failed'): raise JobError('CHILD_PROTOCOL')
    clean = {'version': 1, 'source': 'discogs-bulk', 'phase': value['phase']}
    for key in COUNTERS:
        if key in value:
            if not integer(value[key], 0, 2**53 - 1): raise JobError('CHILD_PROTOCOL')
            clean[key] = value[key]
    if 'verified' in value:
        if type(value['verified']) is not bool: raise JobError('CHILD_PROTOCOL')
        clean['verified'] = value['verified']
    if value['phase'] == 'failed':
        if value.get('code') not in FAILURES: raise JobError('CHILD_PROTOCOL')
        clean['code'] = value['code']
    if 'signal' in value:
        if value['signal'] not in ('SIGINT', 'SIGTERM'): raise JobError('CHILD_PROTOCOL')
        clean['signal'] = value['signal']
    if 'resource' in value:
        if value['resource'] not in RESOURCES: raise JobError('CHILD_PROTOCOL')
        clean['resource'] = value['resource']
    if 'outputState' in value:
        if value['outputState'] not in ('not-created', 'created-unconfirmed', 'complete'): raise JobError('CHILD_PROTOCOL')
        clean['outputState'] = value['outputState']
    return clean

def safe_summary(value):
    if not isinstance(value, dict) or set(value) != COUNTERS - {'xmlBytes', 'retainedGroups'} | {'dropped', 'outputSha256'}: raise JobError('CHILD_PROTOCOL')
    if not isinstance(value['outputSha256'], str) or not SHA.fullmatch(value['outputSha256']): raise JobError('CHILD_PROTOCOL')
    for key in set(value) - {'dropped', 'outputSha256'}:
        if not integer(value[key], 0, 2**53 - 1): raise JobError('CHILD_PROTOCOL')
    if not isinstance(value['dropped'], dict) or set(value['dropped']) - DROP_CODES or any(not integer(count, 0, 2**53 - 1) for count in value['dropped'].values()): raise JobError('CHILD_PROTOCOL')
    return value

def work_usage(path):
    seen = set(); total = 0; count = 0
    for entry in os.scandir(path):
        try: value = entry.stat(follow_symlinks=False)
        except FileNotFoundError: continue
        if not stat.S_ISREG(value.st_mode) or value.st_uid not in (0, os.stat(path).st_uid) or value.st_mode & 0o077: raise JobError('UNSAFE_WORKSPACE')
        count += 1
        if (value.st_dev, value.st_ino) not in seen:
            total += max(value.st_size, value.st_blocks * 512); seen.add((value.st_dev, value.st_ino))
        if total > MAX_JOB_BYTES - MAX_LOG_BYTES - MIB or count > 64: raise JobError('OUTPUT_LIMIT')
    return total

def assert_parser_identity(worker):
    if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (worker.pw_uid, worker.pw_uid, worker.pw_gid, worker.pw_gid) or os.getgroups():
        raise JobError('CHILD_PRIVILEGE')
    with open('/proc/self/status', 'rb') as source: data = source.read(65537)
    if len(data) > 65536: raise JobError('CHILD_PRIVILEGE')
    fields = {}
    for line in data.splitlines():
        key, _, value = line.partition(b':')
        if key in (b'CapEff', b'CapPrm', b'CapAmb', b'NoNewPrivs'):
            if key in fields: raise JobError('CHILD_PRIVILEGE')
            fields[key] = value.strip()
    if fields.get(b'NoNewPrivs') != b'1' or set(fields) != {b'CapEff', b'CapPrm', b'CapAmb', b'NoNewPrivs'} or any(
            not re.fullmatch(br'[a-fA-F0-9]{1,16}', fields[key]) or int(fields[key], 16) != 0 for key in (b'CapEff', b'CapPrm', b'CapAmb')):
        raise JobError('CHILD_PRIVILEGE')

def child_setup(worker):
    os.setgroups([]); os.setgid(worker.pw_gid); os.setuid(worker.pw_uid); os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0)); resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_JOB_BYTES, MAX_JOB_BYTES))
    if ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0): raise JobError('CHILD_PRIVILEGE')  # PR_SET_NO_NEW_PRIVS
    assert_parser_identity(worker)

class Descendants:
    """Only this supervisor's child tree; kernel pidfds prevent PID reuse kills."""
    def __init__(self, root): self.root = root; self.handles = {}; self.sent = set()
    def scan(self):
        todo = [self.root]
        for parent in todo:
            try:
                data = Path('/proc/' + str(parent) + '/task/' + str(parent) + '/children').read_text()
                children = [int(value) for value in data.split()]
            except (FileNotFoundError, ProcessLookupError): continue
            if len(todo) + len(children) > 128: raise JobError('DESCENDANT_LIMIT')
            for child in children:
                if child not in self.handles:
                    try: self.handles[child] = os.pidfd_open(child, 0)
                    except ProcessLookupError: continue
                if child not in todo: todo.append(child)
        return list(self.handles)
    def send(self, number):
        try: self.scan()
        except JobError:
            # Never let a discovery bound prevent terminating already-held
            # pidfds; the systemd cgroup is the final descendant fence.
            pass
        for fd in self.handles.values():
            if (fd, number) in self.sent: continue
            try: signal.pidfd_send_signal(fd, number); self.sent.add((fd, number))
            except ProcessLookupError: pass
    def close(self):
        for fd in self.handles.values(): os.close(fd)

def monitor(child, work_path, job, deadline, requested_signal):
    selector = selectors.DefaultSelector(); buffers = {'stdout': bytearray(), 'stderr': bytearray()}
    for name, pipe in [('stdout', child.stdout), ('stderr', child.stderr)]:
        os.set_blocking(pipe.fileno(), False); selector.register(pipe, selectors.EVENT_READ, name)
    tracker = Descendants(os.getpid()); tracker.scan()
    log = os.open('progress.jsonl', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=job)
    log_size = 0; records = 0; summary = None; last = None; reason = None; stop_at = None; next_scan = 0; verified = False
    try:
        while selector.get_map() or child.poll() is None:
            now = time.monotonic()
            if now >= next_scan:
                tracker.scan(); work_usage(work_path); next_scan = now + .5
            desired = 'SIGNALLED' if requested_signal[0] else 'TIMEOUT' if now >= deadline else None
            if desired and stop_at is None: reason = desired; stop_at = now + GRACE_SECONDS; tracker.send(signal.SIGTERM)
            if stop_at is not None:
                tracker.send(signal.SIGKILL if now >= stop_at else signal.SIGTERM)
                if now >= stop_at + 5 and child.poll() is None: raise JobError('TERMINATION_UNCONFIRMED')
            for key, _ in selector.select(.1):
                data = os.read(key.fileobj.fileno(), 65536)
                if not data:
                    selector.unregister(key.fileobj); continue
                name = key.data; buffers[name].extend(data)
                while b'\n' in buffers[name]:
                    line, _, rest = buffers[name].partition(b'\n'); buffers[name] = bytearray(rest)
                    if len(line) > 16384: raise JobError('CHILD_PROTOCOL')
                    try: value = json.loads(line.decode('utf-8', 'strict'))
                    except (ValueError, UnicodeError): raise JobError('CHILD_PROTOCOL')
                    if name == 'stdout':
                        if summary is not None: raise JobError('CHILD_PROTOCOL')
                        summary = safe_summary(value)
                    else:
                        last = safe_progress(value)
                        if value['phase'] == 'verified' and value.get('verified') is True: verified = True
                        data = encoded(last); log_size += len(data)
                        if log_size > MAX_LOG_BYTES: raise JobError('OUTPUT_LIMIT')
                        if os.write(log, data) != len(data): raise JobError('RECEIPT_IO')
                        os.fsync(log); records += 1
                if len(buffers[name]) > 16384: raise JobError('CHILD_PROTOCOL')
        if any(buffers.values()): raise JobError('CHILD_PROTOCOL')
        child.wait()
        # Successful extraction cannot leave an asynchronous helper running.
        tracker.scan()
        for pid, fd in tracker.handles.items():
            if pid == child.pid: continue
            try:
                state = Path('/proc/' + str(pid) + '/stat').read_text().rsplit(')', 1)[1].split()[0]
                if state != 'Z': tracker.send(signal.SIGKILL); raise JobError('DESCENDANTS_REMAIN')
                try: os.waitpid(pid, os.WNOHANG)
                except ChildProcessError: pass
            except FileNotFoundError: pass
        return {'returnCode': child.returncode, 'reason': reason, 'summary': summary, 'lastProgress': last, 'progressRecords': records, 'progressBytes': log_size, 'verifiedPhase': verified}
    except BaseException:
        tracker.send(signal.SIGTERM)
        try: child.wait(timeout=GRACE_SECONDS)
        except subprocess.TimeoutExpired: tracker.send(signal.SIGKILL); child.wait(timeout=5)
        tracker.send(signal.SIGKILL)
        raise
    finally:
        tracker.close(); selector.close(); os.close(log); child.stdout.close(); child.stderr.close()

def seal_output(work_path, job, worker, evidence_gid, expected, deadline):
    path = os.path.join(work_path, 'evidence.json'); source, before = open_fixed(path, MAX_EVIDENCE_BYTES, (worker.pw_uid,))
    if work_usage(work_path) + before.st_size + MAX_LOG_BYTES + MIB > MAX_JOB_BYTES:
        os.close(source); raise JobError('OUTPUT_LIMIT')
    pending = '.sealed-' + uuid.uuid4().hex + '.tmp'; output = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=job)
    result = hashlib.sha256(); size = 0
    try:
        while True:
            if time.monotonic() >= deadline: raise JobError('TIMEOUT')
            data = os.read(source, MIB)
            if not data: break
            size += len(data)
            if size > MAX_EVIDENCE_BYTES: raise JobError('OUTPUT_LIMIT')
            result.update(data); view = memoryview(data)
            while view: view = view[os.write(output, view):]
        assert_file(path, source, before)
        if result.hexdigest() != expected: raise JobError('OUTPUT_PIN_MISMATCH')
        os.fchown(output, 0, evidence_gid); os.fchmod(output, 0o440); os.fsync(output)
        try: os.stat('evidence.json', dir_fd=job, follow_symlinks=False); raise JobError('OUTPUT_EXISTS')
        except FileNotFoundError: pass
        os.rename(pending, 'evidence.json', src_dir_fd=job, dst_dir_fd=job); os.fsync(job)
        return {'sha256': result.hexdigest(), 'bytes': size, 'uid': 0, 'gid': evidence_gid, 'mode': '0440'}
    finally:
        os.close(source); os.close(output)
        try: os.unlink(pending, dir_fd=job)
        except FileNotFoundError: pass

def run_job(value):
    began = time.monotonic(); deadline = began + value.get('timeoutSeconds', MAX_SECONDS); started = utc()
    value = parse_config(value)
    if os.getuid() != 0: raise JobError('ROOT_SUPERVISOR_REQUIRED')
    worker = pwd.getpwnam(WORKER)
    if worker.pw_uid == 0 or worker.pw_gid == 0: raise JobError('INVALID_WORKER')
    evidence_gid = grp.getgrnam(EVIDENCE_GROUP).gr_gid
    if evidence_gid == 0 or evidence_gid == worker.pw_gid: raise JobError('INVALID_EVIDENCE_GROUP')
    mount = state = lock = gzip_fd = job = work = None; child = None
    interrupted = [None]; previous = {}; receipt = None; active_written = False
    try:
        for number in (signal.SIGTERM, signal.SIGINT):
            previous[number] = signal.signal(number, lambda received, _frame: interrupted.__setitem__(0, signal.Signals(received).name))
        mount = mount_guard(value)
        capacity(); state, lock = lock_state()
        try:
            active = read_small(os.path.join(STATE, 'active.json'), 65536)
            if active.get('status') == 'running': raise JobError('PRIOR_RUN_UNCONFIRMED')
        except FileNotFoundError: pass
        try: os.stat('intake-pending.json', dir_fd=state, follow_symlinks=False); raise JobError('UNRECONCILED_INTAKE')
        except FileNotFoundError: pass
        file_hash(NODE, 256 * MIB, (0,), value['nodeSha256'], deadline=deadline)
        file_hash(EXTRACTOR, 16 * MIB, (0,), value['extractorSha256'], deadline=deadline)
        gzip_fd, gzip_before = open_fixed(value['gzipFile'], 16 * GIB, (0,), value['gzipBytes'])
        if gzip_before.st_dev != os.fstat(mount).st_dev: raise JobError('MOUNT_UNAVAILABLE')
        input_value = {key: value[key] for key in ('gzipSha256', 'gzipBytes', 'catalogSha256', 'catalogBytes', 'dumpDate', 'catalogRevision', 'nodeSha256', 'extractorSha256')}
        key = digest(encoded(input_value)); input_path = os.path.join(STATE, key)
        try: new_directory(state, key, 0o711)
        except FileExistsError: pass
        input_dir = protected_directory(input_path, mode=0o711)
        try:
            for name in os.listdir(input_dir):
                if not re.fullmatch(r'attempt-[1-9][0-9]{0,3}', name): raise JobError('UNRECONCILED_JOB')
                path = os.path.join(input_path, name, 'terminal.json')
                try:
                    prior = read_small(path, 65536)
                    if prior.get('status') == 'completed': raise JobError('ALREADY_COMPLETE')
                except FileNotFoundError: raise JobError('PRIOR_RUN_UNCONFIRMED')
            attempt = 'attempt-' + str(value['attempt'])
            try: new_directory(input_dir, attempt, 0o711)
            except FileExistsError: raise JobError('ATTEMPT_ALREADY_RECORDED')
        finally: os.close(input_dir)
        job_path = os.path.join(input_path, attempt); job = protected_directory(job_path, mode=0o711)
        receipt = {'version': 1, 'status': 'running', 'startedAt': started, 'inputKey': key, 'attempt': value['attempt'], 'inputs': input_value,
                   'configSha256': digest(encoded(value)), 'deadlineSeconds': value.get('timeoutSeconds', MAX_SECONDS)}
        durable_json(job, 'intent.json', receipt); durable_json(state, 'active.json', receipt); active_written = True
        os.mkdir('work', 0o700, dir_fd=job); os.fsync(job)
        work_path = os.path.join(job_path, 'work'); work = protected_directory(work_path, (0, worker.pw_uid), 0o700)
        copy_catalog(value, work, worker, deadline)
        os.fchown(work, worker.pw_uid, worker.pw_gid); os.fsync(work); os.fsync(job); capacity()
        # Reparent orphan helpers to this supervisor; pidfds prevent PID reuse
        # signals. systemd KillMode=control-group remains the hard outer fence.
        if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0): raise JobError('SUBREAPER_UNAVAILABLE')
        environment = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'TZ': 'UTC', 'HOME': '/nonexistent', 'TMPDIR': work_path}
        args = [NODE, '--max-old-space-size=768', EXTRACTOR, value['catalogRevision'], os.path.join(work_path, 'catalog.jsonl'), '-', value['dumpDate'], value['gzipSha256'], os.path.join(work_path, 'evidence.json')]
        if time.monotonic() >= deadline or interrupted[0]: raise JobError('TIMEOUT' if not interrupted[0] else 'SIGNALLED')
        child = subprocess.Popen(args, stdin=gzip_fd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=work_path, env=environment,
                                 close_fds=True, pass_fds=(lock,), start_new_session=True, preexec_fn=lambda: child_setup(worker), bufsize=0)
        durable_json(job, 'child.json', {'version': 1, 'pid': child.pid, 'startedAt': utc(), 'workerUid': worker.pw_uid, 'workerGid': worker.pw_gid})
        result = monitor(child, work_path, job, deadline, interrupted)
        receipt.update({'child': result, 'supervisorSignal': interrupted[0]})
        if result['reason']: raise JobError(result['reason'])
        if result['returnCode'] != 0 or result['summary'] is None or not result['verifiedPhase'] or not result['lastProgress'] or result['lastProgress']['phase'] != 'complete': raise JobError('CHILD_FAILED')
        assert_file(value['gzipFile'], gzip_fd, gzip_before)
        if os.lseek(gzip_fd, 0, os.SEEK_CUR) != value['gzipBytes'] or result['summary']['compressedBytes'] != value['gzipBytes']: raise JobError('INPUT_INCOMPLETE')
        evidence = seal_output(work_path, job, worker, evidence_gid, result['summary']['outputSha256'], deadline)
        if interrupted[0] or time.monotonic() >= deadline: raise JobError('SIGNALLED' if interrupted[0] else 'TIMEOUT')
        evidence['path'] = os.path.join(job_path, 'evidence.json')
        receipt.update({'status': 'completed', 'evidence': evidence, 'verification': {'streamComplete': True, 'gzipAndXmlComplete': True,
                        'fullCompressedSha256': value['gzipSha256'], 'sourceFdConsumedBytes': value['gzipBytes'],
                        'inputMetadataUnchanged': True, 'outputSha256Matches': True}})
    except BaseException as error:
        if child is not None and child.poll() is None:
            tracker = Descendants(os.getpid()); tracker.send(signal.SIGKILL); child.wait(timeout=5); tracker.close()
        if receipt is None: raise
        receipt.update({'status': 'held', 'code': error.code if isinstance(error, JobError) else 'SUPERVISOR_FAILED', 'supervisorSignal': interrupted[0]})
        if child is not None: receipt['childReturnCode'] = child.returncode
    finally:
        if receipt is not None:
            receipt['supervisorSignal'] = interrupted[0]
            if receipt['status'] == 'completed' and (interrupted[0] or time.monotonic() >= deadline):
                receipt.update({'status': 'held', 'code': 'SIGNALLED' if interrupted[0] else 'TIMEOUT'})
            receipt.update({'finishedAt': utc(), 'durationMs': int((time.monotonic() - began) * 1000)})
            durable_json(job, 'terminal.json', receipt)
            if active_written: durable_json(state, 'active.json', receipt)
            if receipt['status'] == 'completed':
                durable_json(state, 'intake-pending.json', {'version': 1, 'inputKey': receipt['inputKey'], 'attempt': receipt['attempt'],
                             'terminalPath': os.path.join(STATE, receipt['inputKey'], 'attempt-' + str(receipt['attempt']), 'terminal.json'),
                             'terminalSha256': digest(encoded(receipt))})
        for number, handler in previous.items(): signal.signal(number, handler)
        for fd in (work, job, gzip_fd, lock, state, mount):
            if fd is not None: os.close(fd)
    return receipt

def main():
    if sys.argv[1:]: raise JobError('INVALID_ARGUMENTS')
    os.umask(0o077); resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    receipt = run_job(parse_config(read_small(CONFIG)))
    print(json.dumps({'version': 1, 'status': receipt['status'], 'inputKey': receipt['inputKey'], 'attempt': receipt['attempt'],
                      **({'code': receipt['code']} if 'code' in receipt else {})}, separators=(',', ':')))
    if receipt['status'] != 'completed': sys.exit(1)

if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(json.dumps({'version': 1, 'status': 'held', 'code': error.code if isinstance(error, JobError) else 'SUPERVISOR_FAILED'}, separators=(',', ':')), file=sys.stderr)
        sys.exit(1)
