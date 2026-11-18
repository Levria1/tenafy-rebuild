param(
  [Parameter(Mandatory=$true)][string]$Server,
  [Parameter(Mandatory=$true)][string]$OrgId
)
$ErrorActionPreference = 'Stop'
# Run as the staff Windows user, never as Administrator or another service user.
$StampHome = Join-Path $env:LOCALAPPDATA 'TenafyStamp'
$StampVenv = Join-Path $StampHome 'venv'
if (!(Test-Path $StampVenv)) {
  py -3 -m venv $StampVenv
  if ($LASTEXITCODE -ne 0) { throw 'Install Python 3.11+ with its Windows launcher first.' }
}
$StampPython = Join-Path $StampVenv 'Scripts\python.exe'
& $StampPython -m pip install $PSScriptRoot
if ($LASTEXITCODE -ne 0) { throw 'Helper installation failed.' }
& $StampPython -m tenafy_stamp.cli setup --server $Server --org-id $OrgId --portal-profile (Join-Path $PSScriptRoot 'portal.example.json')
if ($LASTEXITCODE -ne 0) { throw 'Workstation setup failed.' }
Write-Host 'Installed. Chrome must be installed. An attended portal-map verification is still required.'
