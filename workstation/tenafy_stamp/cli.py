from __future__ import annotations

import argparse
import base64
import ctypes
import getpass
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from .api import Api
from .browser import BrowserRunner, validate_profile
from .security import HelperError, credentials, launch_ticket, save_credentials, server_origin, state_dir


@contextmanager
def workstation_lock(origin):
    if os.name != 'nt':
        raise HelperError('windows_workstation_required')
    import hashlib
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    name = 'Local\\TenafyStamp-' + hashlib.sha256(origin.encode()).hexdigest()[:24]
    handle = kernel.CreateMutexW(None, False, name)
    if not handle:
        raise HelperError('workstation_lock_failed')
    try:
        if ctypes.get_last_error() == 183:
            raise HelperError('another_stamping_window_is_running')
        yield
    finally:
        kernel.CloseHandle(handle)


def ticket_org(ticket):
    try:
        body=ticket.split('.')[1]
        v=json.loads(base64.urlsafe_b64decode(body+'='*((-len(body))%4)))
        return str(v['orgId'])
    except (ValueError, KeyError, IndexError):
        raise HelperError('invalid_launch_ticket') from None


def setup(args):
    import winreg
    origin = server_origin(args.server)
    if not args.org_id.isdecimal():
        raise HelperError('organisation_id_required')
    root = state_dir()
    profile_path = root / 'portal.json'
    if not profile_path.exists():
        shutil.copyfile(args.portal_profile, profile_path)
    tin, password = getpass.getpass('eTAX TIN (hidden): '), getpass.getpass('eTAX password (hidden): ')
    save_credentials(origin, tin, password)
    config = {'server': origin, 'org_id': args.org_id, 'profile': str(profile_path)}
    (root / 'config.json').write_text(json.dumps(config), encoding='utf-8')
    # Restrict the browser/certificate workspace; chmod is NOT a Windows ACL.
    result = subprocess.run(['whoami','/user','/fo','csv','/nh'], capture_output=True,text=True,check=True)
    import csv
    sid = next(csv.reader([result.stdout.strip()]))[1]
    subprocess.run(['icacls',str(root),'/inheritance:r','/grant:r',f'*{sid}:(OI)(CI)F','*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F'], check=True,stdout=subprocess.DEVNULL)
    pythonw = Path(sys.executable).with_name('pythonw.exe')
    command = subprocess.list2cmdline([str(pythonw), '-m', 'tenafy_stamp.cli', 'run']) + ' "%1"'
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\tenafy-stamp') as key:
        winreg.SetValueEx(key,'',0,winreg.REG_SZ,'URL:Tenafy stamping workstation')
        winreg.SetValueEx(key,'URL Protocol',0,winreg.REG_SZ,'')
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\tenafy-stamp\shell\open\command') as key:
        winreg.SetValueEx(key,'',0,winreg.REG_SZ,command)
    print('Workstation installed for this Windows user. Credentials are in the Windows vault.')
    print('The portal profile must pass the attended walkthrough before live jobs can run.')


def run(uri):
    root = state_dir()
    config = json.loads((root / 'config.json').read_text(encoding='utf-8'))
    origin = server_origin(config['server'])
    ticket = launch_ticket(uri)
    if ticket_org(ticket) != str(config['org_id']):
        raise HelperError('wrong_organisation_for_this_workstation')
    profile = json.loads(Path(config['profile']).read_text(encoding='utf-8'))
    validate_profile(profile)  # Fail BEFORE claiming a job if setup is incomplete.
    creds = credentials(origin)
    from playwright.sync_api import sync_playwright
    with workstation_lock(origin), sync_playwright() as p:
        context = p.chromium.launch_persistent_context(str(root / 'browser'), channel='chrome', headless=False, accept_downloads=True)
        try:
            api = Api(origin)
            job = api.claim(ticket)  # Once only; never replay a timeout.
            if str(job['job']['org_id']) != str(config['org_id']):
                raise HelperError('wrong_organisation_for_this_workstation')
            jobs = root / 'temporary'; jobs.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(prefix='stamp-',dir=jobs) as directory:
                runner = BrowserRunner(context.new_page(), api, job['payload'], profile, creds, Path(directory))
                try:
                    runner.run()
                except HelperError:
                    if runner.submission_started:
                        ctypes.windll.user32.MessageBoxW(None,
                            'The application may already be submitted or paid. Do not start another. Check the existing IRD application in this browser, and attach its certificate in Tenafy if needed. Close this browser when finished.',
                            'Tenafy — verify existing stamping', 0x30)
                        # Preserve the bank/portal window for staff reconciliation.
                        try:
                            context.wait_for_event('close', timeout=30*60*1000)
                        except Exception:
                            pass
                    raise
        finally:
            context.close()


def main():
    parser=argparse.ArgumentParser(description='Tenafy attended stamping workstation')
    commands=parser.add_subparsers(dest='command',required=True)
    install=commands.add_parser('setup');install.add_argument('--server',required=True);install.add_argument('--org-id',required=True)
    install.add_argument('--portal-profile',type=Path,required=True)
    job=commands.add_parser('run');job.add_argument('uri')
    commands.add_parser('check')
    args=parser.parse_args()
    try:
        if args.command=='setup':
            setup(args)
        elif args.command=='run':
            run(args.uri)
        else:
            root=state_dir();config=json.loads((root/'config.json').read_text(encoding='utf-8'))
            validate_profile(json.loads(Path(config['profile']).read_text(encoding='utf-8')))
            credentials(server_origin(config['server']))
            print('Workstation and portal mapping are configured. Live portal acceptance is a separate check.')
    except Exception as exc:
        code = str(exc) if isinstance(exc,HelperError) else 'workstation_error_check_tenafy_job'
        if os.name=='nt':
            ctypes.windll.user32.MessageBoxW(None, f'Stamping stopped: {code}.\nCheck the existing job in Tenafy before starting again.', 'Tenafy stamping', 0x10)
        else:
            print(f'Stamping stopped: {code}',file=sys.stderr)
        return 1
    return 0


if __name__=='__main__':
    raise SystemExit(main())
