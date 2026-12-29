#!/usr/bin/python3
"""Synthetic-only adapter custody tests. No service, provider or real token."""
import ctypes
import hashlib
import io
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

sys.dont_write_bytecode=True
SCRIPT=Path(__file__).resolve().with_name('discover-start.py')
spec=importlib.util.spec_from_file_location('discover_start',SCRIPT)
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
SYNTHETIC=b'Synthetic_Reader_Credential_Not_Real_1234567890\n'

def acl(path,value):
    lib=ctypes.CDLL('libacl.so.1',use_errno=True)
    lib.acl_from_text.argtypes=[ctypes.c_char_p];lib.acl_from_text.restype=ctypes.c_void_p
    lib.acl_set_file.argtypes=[ctypes.c_char_p,ctypes.c_int,ctypes.c_void_p]
    lib.acl_free.argtypes=[ctypes.c_void_p]
    entry=lib.acl_from_text(value.encode());assert entry
    try:
        if lib.acl_set_file(os.fsencode(path),0x8000,entry):raise OSError(ctypes.get_errno(),'synthetic ACL failed')
    finally:lib.acl_free(entry)

@unittest.skipUnless(sys.platform.startswith('linux'),'Linux descriptor and systemd custody adapter')
class AdapterTests(unittest.TestCase):
    def setUp(self):
        # Root's /run fixture permits the real nobody proof without changing
        # private home ancestry. Ordinary Linux users keep fixtures in their home.
        fixture_parent='/run' if os.getuid()==0 else str(Path.home().resolve())
        self.root=Path(tempfile.mkdtemp(prefix='tpv-discover-start-qa-',dir=fixture_parent))
        os.chmod(self.root,0o755)
        self.source=self.root/'source';self.source.mkdir(mode=0o700)
        self.runtime=self.root/'runtime';self.runtime.mkdir(mode=0o700)
        self.token=self.source/module.NAME;self.token.write_bytes(SYNTHETIC);os.chmod(self.token,0o400)
    def tearDown(self):shutil.rmtree(self.root)
    def test_owner_copy_is_atomic_private_and_source_unchanged(self):
        before=self.token.stat();digest=hashlib.sha256(self.token.read_bytes()).digest()
        self.assertEqual(module.copy_credential(str(self.source),str(self.runtime)),{'ok':True,'uid':os.getuid(),'mode':'0400'})
        target=self.runtime/module.NAME;value=target.stat()
        self.assertEqual(stat.S_IMODE(value.st_mode),0o400);self.assertEqual(value.st_uid,os.getuid());self.assertEqual(value.st_nlink,1)
        self.assertEqual(target.read_bytes(),SYNTHETIC.strip());self.assertEqual(hashlib.sha256(self.token.read_bytes()).digest(),digest)
        self.assertEqual(module.file_identity(self.token.stat()),module.file_identity(before))
        self.assertEqual(list(self.runtime.iterdir()),[target])
        module.copy_credential(str(self.source),str(self.runtime))
    def test_invalid_content_and_bounds(self):
        for value in [b'x'*31,b'x'*257,b'x'*513,b'x'*40+b'!',b'\xff'*40,b'x'*40+b'\x00']:
            self.token.write_bytes(value)
            with self.subTest(size=len(value)),self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
            self.assertEqual(list(self.runtime.iterdir()),[])
    def test_symlink_hardlink_and_source_mode_rejected(self):
        real=self.source/'real';self.token.rename(real);self.token.symlink_to(real)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        self.token.unlink();real.rename(self.token);os.link(self.token,real)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        real.unlink();os.chmod(self.token,0o660)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        os.chmod(self.token,0o444)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
    def test_parent_alias_runtime_mode_and_destination_alias_rejected(self):
        alias=self.root/'alias';alias.symlink_to(self.source,target_is_directory=True)
        for source in [str(alias),str(self.source)+'/../source']:
            with self.assertRaises(Exception):module.copy_credential(source,str(self.runtime))
        os.chmod(self.runtime,0o750)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        os.chmod(self.runtime,0o700);(self.runtime/module.NAME).symlink_to(self.token)
        with self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
    def test_fixed_main_exec_and_closed_check(self):
        environment={'CREDENTIALS_DIRECTORY':str(self.source),'RUNTIME_DIRECTORY':str(self.runtime),'SYNTHETIC_MARKER':'unchanged'}
        calls=[]
        with patch.object(module,'RUNTIME',str(self.runtime)),patch.dict(os.environ,environment,clear=True),patch.object(sys,'argv',['discover-start.py']),patch.object(os,'execve',side_effect=lambda *args:calls.append(args)):
            module.main()
        self.assertEqual(calls[0][0],'/opt/tpv-discover-refresh/node');self.assertEqual(calls[0][1],module.ARGV)
        self.assertEqual(calls[0][2],{**environment,'CREDENTIALS_DIRECTORY':str(self.runtime)})
        self.assertNotIn(SYNTHETIC.strip().decode(),json.dumps(calls))
        with patch.object(module,'RUNTIME',str(self.runtime)),patch.dict(os.environ,environment,clear=True),patch.object(sys,'argv',['discover-start.py','--arbitrary-command']):
            with self.assertRaises(module.CustodyError):module.main()
        with patch.dict(os.environ,environment,clear=True),patch.object(sys,'argv',['discover-start.py']):
            with self.assertRaises(module.CustodyError):module.main()
        output=io.StringIO()
        with patch.object(module,'RUNTIME',str(self.runtime)),patch.dict(os.environ,environment,clear=True),patch.object(sys,'argv',['discover-start.py','--check']),patch.object(os,'execve',side_effect=AssertionError('check must not exec')),redirect_stdout(output):
            module.main()
        self.assertEqual(json.loads(output.getvalue()),{'ok':True,'uid':os.getuid(),'mode':'0400'})
        self.assertNotIn(SYNTHETIC.strip().decode(),output.getvalue())
    def test_descriptor_drift_and_interrupted_promotion_fail_closed(self):
        read=os.read
        def drift(fd,size):
            value=read(fd,size)
            changed=self.source/'changed';changed.write_bytes(SYNTHETIC);os.chmod(changed,0o400);changed.replace(self.token)
            return value
        with patch.object(os,'read',side_effect=drift),self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        self.assertEqual(list(self.runtime.iterdir()),[])
        with patch.object(os,'rename',side_effect=OSError('synthetic interruption')),self.assertRaises(Exception):module.copy_credential(str(self.source),str(self.runtime))
        self.assertEqual(list(self.runtime.iterdir()),[])
    def test_service_template_uses_fixed_isolated_runtime_adapter(self):
        lines=SCRIPT.with_name('tpv-discover-refresh.service').read_text().splitlines()
        self.assertIn('RuntimeDirectory=tpv-discover-refresh',lines)
        self.assertIn('RuntimeDirectoryMode=0700',lines)
        self.assertEqual([line for line in lines if line.startswith('ExecStart=')],['ExecStart=/usr/bin/python3 -I /opt/tpv-discover-refresh/discover-start.py'])
        self.assertIn('User=tpv-discover-refresh',lines)
        self.assertIn('UMask=0077',lines)
        self.assertIn('LoadCredential=catalog-reader-token:/etc/tpv-karaoke-catalog/service-token',lines)
    def test_invalid_cli_logs_only_closed_error_without_reading_credentials(self):
        result=subprocess.run(['/usr/bin/python3','-I','-B',str(SCRIPT),'--arbitrary-command'],capture_output=True,timeout=10,env={})
        self.assertEqual(result.returncode,1);self.assertEqual(result.stdout,b'')
        self.assertEqual(json.loads(result.stderr),{'ok':False,'code':'CREDENTIAL_START_UNAVAILABLE'})
        self.assertNotIn(SYNTHETIC.strip(),result.stdout+result.stderr)
    @unittest.skipUnless(hasattr(os,'getuid') and os.getuid()==0,'Requires existing root/nobody for synthetic ACL proof')
    def test_real_nobody_reads_root0440_named_acl_then_creates_own0400(self):
        uid=65534;gid=65534
        self.assertEqual(subprocess.check_output(['/usr/bin/id','-u','nobody']).strip(),b'65534')
        os.chown(self.runtime,uid,gid)
        acl(self.source,'u::rwx,u:65534:r-x,g::---,m::r-x,o::---')
        acl(self.token,'u::r--,u:65534:r--,g::---,m::r--,o::---')
        self.assertEqual(self.token.stat().st_uid,0);self.assertEqual(stat.S_IMODE(self.token.stat().st_mode),0o440)
        before=module.file_identity(self.token.stat());digest=hashlib.sha256(self.token.read_bytes()).digest()
        owned=self.root/'adapter.py';shutil.copyfile(SCRIPT,owned);os.chmod(owned,0o444)
        command='import importlib.util,json,sys; s=importlib.util.spec_from_file_location("adapter",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(json.dumps(m.copy_credential(sys.argv[2],sys.argv[3])))'
        result=subprocess.run(['/usr/sbin/runuser','--user','nobody','--','/usr/bin/python3','-I','-c',command,str(owned),str(self.source),str(self.runtime)],capture_output=True,check=True,timeout=10)
        self.assertEqual(result.stderr,b'');self.assertEqual(json.loads(result.stdout),{'ok':True,'uid':uid,'mode':'0400'})
        copied=self.runtime/module.NAME;self.assertEqual(copied.stat().st_uid,uid);self.assertEqual(stat.S_IMODE(copied.stat().st_mode),0o400)
        self.assertEqual(copied.read_bytes(),SYNTHETIC.strip());self.assertEqual(module.file_identity(self.token.stat()),before)
        self.assertEqual(hashlib.sha256(self.token.read_bytes()).digest(),digest)
        self.assertNotIn(SYNTHETIC.strip(),result.stdout+result.stderr)

if __name__=='__main__':unittest.main(verbosity=2)
