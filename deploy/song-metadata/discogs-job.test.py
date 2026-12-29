#!/usr/bin/python3
"""Synthetic operator tests; never load production config or a real dump."""
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

SOURCE = Path(__file__).with_name('discogs-job.py')
spec = importlib.util.spec_from_file_location('discogs_job', SOURCE)
job = importlib.util.module_from_spec(spec); spec.loader.exec_module(job)
HASH = lambda value: hashlib.sha256(value).hexdigest()
XML = b'<releases><release id="101"><artists><artist><id>11</id><name>Fixture Artist</name></artist></artists><title>Fixture Release</title><genres><genre>Rock</genre></genres><tracklist><track><title>Fixture Song</title></track></tracklist></release></releases>'

def config(mount='/mnt/TPV-App-Storage'):
    return {'version': 1, 'attempt': 1, 'gzipFile': mount + '/' + 'a'*64 + '.xml.gz', 'gzipSha256': 'a'*64, 'gzipBytes': 100,
            'catalogFile': '/var/lib/example/catalog.jsonl', 'catalogSha256': 'b'*64, 'catalogBytes': 100, 'dumpDate': '2026-12-01',
            'catalogRevision': '37', 'mountUuid': '00000000-0000-0000-0000-000000000000', 'nodeSha256': 'c'*64, 'extractorSha256': 'd'*64}

class PureTests(unittest.TestCase):
    def test_parser_identity_requires_exact_actor_no_groups_zero_caps_and_no_new_privileges(self):
        worker=SimpleNamespace(pw_uid=1234,pw_gid=1235)
        data=b'CapEff:\t0000000000000000\nCapPrm:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\n'
        def check(value=data,uid=1234,gid=1235,groups=None):
            with patch.object(os,'getuid',return_value=uid),patch.object(os,'geteuid',return_value=uid),patch.object(os,'getgid',return_value=gid),patch.object(os,'getegid',return_value=gid),patch.object(os,'getgroups',return_value=groups or []),patch('builtins.open',return_value=io.BytesIO(value)):
                job.assert_parser_identity(worker)
        check()
        for key in [b'CapEff',b'CapPrm',b'CapAmb']:
            with self.assertRaises(job.JobError):check(data.replace(key+b':\t0000000000000000',key+b':\t0000000000000001'))
            with self.assertRaises(job.JobError):check(data.replace(key+b':\t0000000000000000\n',b''))
        for changed in [{'uid':1236},{'gid':1236},{'groups':[1235]},{'value':data.replace(b'NoNewPrivs:\t1',b'NoNewPrivs:\t0')}]:
            with self.assertRaises(job.JobError):check(**changed)
    def test_closed_config_rejects_unknown_bool_bounds_and_unsafe_paths(self):
        self.assertEqual(job.parse_config(config()), config())
        for key, value in [('extra', 'secret'), ('version', True), ('attempt', 0), ('gzipBytes', 17*job.GIB), ('catalogBytes', job.MAX_CATALOG_BYTES+1),
                           ('timeoutSeconds', job.MAX_SECONDS+1), ('gzipFile', '/tmp/wrong.xml.gz'), ('catalogFile', '/var/lib/../etc/file'), ('mountUuid', 'arbitrary'), ('dumpDate', '2026-02-30')]:
            with self.subTest(key=key), self.assertRaises(job.JobError): job.parse_config({**config(), key:value})
    def test_progress_is_static_and_drops_arbitrary_source_text(self):
        value = job.safe_progress({'version':1,'source':'discogs-bulk','phase':'failed','code':'ABORTED','signal':'SIGTERM','outputState':'not-created',
                                   'observedReleases':3,'raw':'NEVER_COPY_SOURCE'})
        self.assertNotIn('raw',value); self.assertNotIn('NEVER_COPY_SOURCE',json.dumps(value))
        for changed in [{'code':'user text'}, {'signal':'anything'}, {'observedReleases':True}]:
            with self.assertRaises(job.JobError): job.safe_progress({**value, **changed})

@unittest.skipUnless(os.getuid()==0 and os.path.exists('/run'),'Linux root synthetic custody/subprocess tests')
class OperatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # /run is commonly noexec. A uniquely owned disposable directory on
        # the executable root filesystem preserves the production path checks.
        cls.root=Path(tempfile.mkdtemp(prefix='tpv-discogs-job-qa-',dir='/var/lib'));os.chmod(cls.root,0o755)
        cls.node=cls.root/'node'; shutil.copyfile(shutil.which('node'),cls.node);os.chmod(cls.node,0o555)
        cls.node_sha=HASH(cls.node.read_bytes())
        cls.bundle=cls.root/'discogs-bulk.mjs'
        subprocess.run([str(Path.cwd()/'node_modules/.bin/esbuild'),'deploy/song-metadata/discogs-bulk.ts','--bundle','--platform=node','--format=esm','--log-level=error','--outfile='+str(cls.bundle)],check=True,capture_output=True)
        os.chmod(cls.bundle,0o444);cls.bundle_sha=HASH(cls.bundle.read_bytes())
    @classmethod
    def tearDownClass(cls):shutil.rmtree(cls.root)
    def setUp(self):
        self.root_case=Path(tempfile.mkdtemp(prefix='case-',dir=self.root));os.chmod(self.root_case,0o755)
        self.state=self.root_case/'state';self.state.mkdir(mode=0o711);os.chmod(self.state,0o711)
        self.mount=self.root_case/'mount';self.mount.mkdir(mode=0o755)
        data=gzip.compress(XML);self.gzip=self.mount/(HASH(data)+'.xml.gz');self.gzip.write_bytes(data);os.chmod(self.gzip,0o400)
        self.catalog=self.root_case/'catalog.jsonl';self.catalog.write_bytes(b'{"videoId":"aaaaaaaaaaA","artist":"Fixture Artist","title":"Fixture Song"}\n');os.chmod(self.catalog,0o400)
        self.config={**config(str(self.mount)),'gzipFile':str(self.gzip),'gzipSha256':HASH(data),'gzipBytes':len(data),'catalogFile':str(self.catalog),
                     'catalogSha256':HASH(self.catalog.read_bytes()),'catalogBytes':self.catalog.stat().st_size,'nodeSha256':self.node_sha,'extractorSha256':self.bundle_sha,'timeoutSeconds':10}
    def tearDown(self):shutil.rmtree(self.root_case)
    def harness(self, extra=''):
        file=self.root_case/'harness.py'
        file.write_text('import importlib.util,json,os,sys\nfrom pathlib import Path\n'+
            's=importlib.util.spec_from_file_location("job",'+repr(str(SOURCE.resolve()))+');m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n'+
            'm.STATE='+repr(str(self.state))+';m.MOUNT='+repr(str(self.mount))+';m.NODE='+repr(str(self.node))+';m.EXTRACTOR='+repr(str(self.bundle))+'\n'+
            'm.WORKER="nobody";m.EVIDENCE_GROUP="www-data";m.GRACE_SECONDS=.3\n'+
            'm.mount_guard=lambda value:m.protected_directory(m.MOUNT);m.capacity=lambda:None\n'+
            extra+'\nos.umask(0o077)\n'+
            'try:\n r=m.run_job(json.loads(Path(sys.argv[1]).read_text()));print(json.dumps(r))\n'+
            'except m.JobError as e:print(json.dumps({"code":e.code}))\n')
        cfg=self.root_case/'config.json';cfg.write_text(json.dumps(self.config));os.chmod(cfg,0o600)
        return ['/usr/bin/python3','-I',str(file),str(cfg)]
    def invoke(self, extra='', timeout=20):
        result=subprocess.run(self.harness(extra),capture_output=True,timeout=timeout,check=True)
        self.assertEqual(result.stderr,b'');return json.loads(result.stdout)
    def test_actual_unprivileged_stdin_worker_completes_and_root_seals_without_changing_inputs(self):
        before=self.gzip.stat();prior=HASH(self.gzip.read_bytes());out=self.invoke()
        self.assertEqual(out['status'],'completed',out);self.assertTrue(out['child']['verifiedPhase']);self.assertEqual(out['child']['returnCode'],0)
        self.assertEqual(out['verification']['sourceFdConsumedBytes'],self.config['gzipBytes']);self.assertTrue(out['verification']['streamComplete'])
        evidence=Path(out['evidence']['path']);info=evidence.stat()
        self.assertEqual(info.st_uid,0);self.assertEqual(info.st_gid,33);self.assertEqual(stat.S_IMODE(info.st_mode),0o440);self.assertEqual(info.st_nlink,1)
        self.assertEqual(HASH(evidence.read_bytes()),out['evidence']['sha256']);self.assertEqual(json.loads(evidence.read_text())['counts']['candidateGroups'],1)
        self.assertEqual(job.identity(self.gzip.stat()),job.identity(before));self.assertEqual(HASH(self.gzip.read_bytes()),prior)
        self.assertEqual(self.invoke()['code'],'UNRECONCILED_INTAKE')
        pending=json.loads((self.state/'intake-pending.json').read_text());terminal=Path(pending['terminalPath']).read_bytes()
        self.assertEqual(HASH(terminal),pending['terminalSha256']);self.assertNotIn('CREDENTIALS_DIRECTORY',json.dumps(out))
    def test_wrong_full_archive_pin_never_seals_or_marks_intake_pending(self):
        changed=self.mount/('f'*64+'.xml.gz');self.gzip.rename(changed);self.config.update(gzipFile=str(changed),gzipSha256='f'*64)
        out=self.invoke();self.assertEqual(out['status'],'held');self.assertEqual(out['code'],'CHILD_FAILED')
        self.assertEqual(out['child']['lastProgress']['code'],'PIN_MISMATCH');self.assertNotIn('evidence',out)
        self.assertFalse((self.state/'intake-pending.json').exists())
    def test_signal_after_full_parse_during_sealing_never_admits_intake(self):
        extra='seal=m.seal_output\ndef stop_after_seal(*args):\n result=seal(*args);os.kill(os.getpid(),15);return result\nm.seal_output=stop_after_seal\n'
        out=self.invoke(extra)
        self.assertEqual(out['status'],'held');self.assertEqual(out['code'],'SIGNALLED');self.assertEqual(out['supervisorSignal'],'SIGTERM')
        self.assertEqual(out['child']['returnCode'],0);self.assertFalse((self.state/'intake-pending.json').exists())
    def test_signal_and_deadline_are_authoritative_and_child_has_no_inherited_credentials(self):
        # A fixed synthetic executable stands in for Node, not an operator option.
        fake=self.root_case/'fake-node';fake.write_text('#!/usr/bin/python3\nimport os,time,sys\nassert "CREDENTIALS_DIRECTORY" not in os.environ\nassert "TOKEN" not in os.environ\nprint(\'{"version":1,"source":"discogs-bulk","phase":"input"}\',file=sys.stderr,flush=True)\ntime.sleep(30)\n');os.chmod(fake,0o555)
        self.config.update(nodeSha256=HASH(fake.read_bytes()),timeoutSeconds=1)
        extra='m.NODE='+repr(str(fake))
        out=self.invoke(extra);self.assertEqual(out['status'],'held');self.assertEqual(out['code'],'TIMEOUT');self.assertNotIn('evidence',out)
        self.config['attempt']=2;self.config['timeoutSeconds']=20
        cmd=self.harness(extra);child=subprocess.Popen(cmd,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env={**os.environ,'TOKEN':'synthetic-only','CREDENTIALS_DIRECTORY':'/not-a-real-credential'})
        stop=time.monotonic()+3
        while not list(self.state.glob('*/attempt-2/child.json')) and time.monotonic()<stop:time.sleep(.02)
        child.send_signal(signal.SIGTERM);stdout,stderr=child.communicate(timeout=10);self.assertEqual(stderr,b'')
        out=json.loads(stdout);self.assertEqual(out['status'],'held');self.assertEqual(out['supervisorSignal'],'SIGTERM');self.assertEqual(out['code'],'SIGNALLED')
    def test_deadline_terminates_an_escaped_descendant_before_any_seal(self):
        fake=self.root_case/'fake-node'
        fake.write_text('#!/usr/bin/python3\nimport subprocess,time,sys\nfrom pathlib import Path\n'+
            'p=subprocess.Popen(["/usr/bin/python3","-c","import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(30)"],start_new_session=True)\n'+
            'Path("descendant.pid").write_text(str(p.pid))\n'+
            'print(\'{"version":1,"source":"discogs-bulk","phase":"input"}\',file=sys.stderr,flush=True)\ntime.sleep(30)\n')
        os.chmod(fake,0o555);self.config.update(nodeSha256=HASH(fake.read_bytes()),timeoutSeconds=1)
        out=self.invoke('m.NODE='+repr(str(fake)))
        self.assertEqual(out['status'],'held');self.assertEqual(out['code'],'TIMEOUT');self.assertNotIn('evidence',out)
        pid=int(next(self.state.glob('*/attempt-1/work/descendant.pid')).read_text())
        self.assertFalse(Path('/proc/'+str(pid)).exists());self.assertFalse((self.state/'intake-pending.json').exists())
    def test_parent_crash_keeps_kernel_exclusion_and_abandoned_intent_holds_after_child_exit(self):
        fake=self.root_case/'fake-node';fake.write_text('#!/usr/bin/python3\nimport time\ntime.sleep(30)\n');os.chmod(fake,0o555)
        self.config.update(nodeSha256=HASH(fake.read_bytes()),timeoutSeconds=20)
        extra='m.NODE='+repr(str(fake));supervisor=subprocess.Popen(self.harness(extra),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        pidfd=None
        try:
            stop=time.monotonic()+3;records=[]
            while not records and time.monotonic()<stop:
                records=list(self.state.glob('*/attempt-1/child.json'));time.sleep(.02)
            self.assertTrue(records);pid=json.loads(records[0].read_text())['pid'];pidfd=os.pidfd_open(pid)
            supervisor.kill();supervisor.communicate(timeout=5)
            self.assertEqual(self.invoke(extra)['code'],'BUSY')
            signal.pidfd_send_signal(pidfd,signal.SIGKILL)
            stop=time.monotonic()+3
            while Path('/proc/'+str(pid)).exists() and time.monotonic()<stop:time.sleep(.02)
            self.assertEqual(self.invoke(extra)['code'],'PRIOR_RUN_UNCONFIRMED')
        finally:
            if supervisor.poll() is None:supervisor.kill();supervisor.communicate(timeout=5)
            if pidfd is not None:
                try:signal.pidfd_send_signal(pidfd,signal.SIGKILL)
                except ProcessLookupError:pass
                os.close(pidfd)
    def test_durable_receipt_handles_short_write_and_kernel_lock_never_unlinks(self):
        fd=os.open(self.state,os.O_RDONLY|os.O_DIRECTORY);write=os.write
        try:
            with patch.object(os,'write',side_effect=lambda handle,data:write(handle,data[:max(1,len(data)//2)])):
                job.durable_json(fd,'proof.json',{'version':1,'result':'synthetic'})
            self.assertEqual(json.loads((self.state/'proof.json').read_text()),{'version':1,'result':'synthetic'})
        finally:os.close(fd)
        with patch.object(job,'STATE',str(self.state)):
            parent,lock=job.lock_state()
            try:
                with self.assertRaises(job.JobError) as caught:job.lock_state()
                self.assertEqual(caught.exception.code,'BUSY')
            finally:os.close(lock);os.close(parent)
            parent,lock=job.lock_state();os.close(lock);os.close(parent)
        self.assertTrue((self.state/'extract.flock').is_file());self.assertEqual((self.state/'extract.flock').stat().st_size,0)
    def test_mount_guard_uses_visible_fd_mount_id_and_accepts_readonly_stacked_view(self):
        source_open=open;source_stat=os.stat;device=self.mount.stat().st_dev
        prefix='2 0 '+str(os.major(device))+':'+str(os.minor(device))+' / '+str(self.mount)+' ro - ext4 /dev/synthetic rw\n'
        hidden='1 0 1:1 / '+str(self.mount)+' rw - ext4 /dev/hidden rw\n'
        def run(record,uuid_device=device):
            def opener(path,*args,**kwargs):
                if path=='/proc/self/mountinfo':return io.BytesIO((hidden+record).encode())
                if str(path).startswith('/proc/self/fdinfo/'):return io.BytesIO(b'mnt_id:\t2\n')
                return source_open(path,*args,**kwargs)
            def statter(path,*args,**kwargs):
                if str(path).startswith('/dev/disk/by-uuid/'):return SimpleNamespace(st_mode=stat.S_IFBLK|0o600,st_rdev=uuid_device)
                return source_stat(path,*args,**kwargs)
            with patch.object(job,'MOUNT',str(self.mount)),patch('builtins.open',side_effect=opener),patch.object(os,'stat',side_effect=statter):
                fd=job.mount_guard(self.config);os.close(fd)
        run(prefix)
        for wrong in [prefix.replace(' / '+str(self.mount),' /subdir '+str(self.mount)),prefix.replace(' - ext4 ',' - xfs '),prefix.replace(str(self.mount),str(self.mount)+'-hidden')]:
            with self.assertRaises(job.JobError):run(wrong)
        with self.assertRaises(job.JobError):run(prefix,os.makedev(1,1))

if __name__=='__main__':unittest.main(verbosity=2)
