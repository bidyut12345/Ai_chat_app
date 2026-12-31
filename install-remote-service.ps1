<#
  RiSriGPT - installs or removes the Windows Service that enables Remote Desktop
  on the Windows 11 lock screen ONLY when no RDP session is connected.

  Security:
    * Copies the compiled executable into %ProgramFiles%\RiSriGPT\RemoteDesktop\
      so non-admin users cannot overwrite a SYSTEM service binary.
    * Restricts the control named pipe (\\.\pipe\RiSriGPT.RemoteDesktop) strictly
      to SYSTEM, BUILTIN\Administrators, and the explicitly authorized user SID.
    * Never stores or logs Windows passwords or PINs.
    * Never touches winlogon.exe tokens.

  Usage:
    .\install-remote-service.ps1                install & start service
    .\install-remote-service.ps1 -EnableSas     also allow Ctrl+Alt+Del (SoftwareSASGeneration=1)
    .\install-remote-service.ps1 -Remove        stop & uninstall service completely
#>
param(
  [switch]$Remove,
  [switch]$EnableSas,
  [string]$AllowedSid = ''
)

$ErrorActionPreference = 'Stop'
$root        = Split-Path -Parent $MyInvocation.MyCommand.Path
$serviceName = 'RiSriGPTRemoteDesktop'
$displayName = 'RiSriGPT Remote Desktop Service'
$description = 'Provides console lock-screen remote desktop access for RiSriGPT admins when no RDP session is connected.'
$installDir  = Join-Path $env:ProgramFiles 'RiSriGPT\RemoteDesktop'
$installedExe = Join-Path $installDir 'RiSriGPTRemoteService.exe'
$regPath     = 'HKLM:\SOFTWARE\RiSriGPT\RemoteDesktop'
$buildScript = Join-Path $root 'server\services\remote-service\build-remote-service.ps1'
$builtExe    = Join-Path $root 'server\services\remote-service\RiSriGPTRemoteService.exe'

# Capture caller SID BEFORE elevating so the service pipe grants access to the right account.
if (-not $AllowedSid) {
  $AllowedSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
          ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  $psArgs = @('-NoProfile','-ExecutionPolicy','Bypass','-File', "`"$PSCommandPath`"", '-AllowedSid', "`"$AllowedSid`"")
  if ($Remove) { $psArgs += '-Remove' }
  if ($EnableSas) { $psArgs += '-EnableSas' }
  Write-Host 'Asking for administrator rights...'
  Start-Process powershell -Verb RunAs -ArgumentList $psArgs -Wait
  return
}

function Remove-RemoteService {
  $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne 'Stopped') {
      Write-Host "Stopping $serviceName..."
      Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 700
    }
    & sc.exe delete $serviceName | Out-Null
    Write-Host "Removed Windows Service '$serviceName'."
  } else {
    Write-Host "Service '$serviceName' is not installed."
  }
  if (Test-Path $regPath) {
    Remove-Item -Path $regPath -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "Removed registry settings $regPath."
  }
  if (Test-Path $installDir) {
    Start-Sleep -Milliseconds 400
    Remove-Item -Path $installDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "Removed $installDir."
  }
}

if ($Remove) {
  Remove-RemoteService
  return
}

# 1. Build executable if missing
if (-not (Test-Path $builtExe)) {
  if (-not (Test-Path $buildScript)) { throw "Missing build script: $buildScript" }
  & $buildScript
}

# 2. Stop existing service so exe can be replaced cleanly
$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing -and $existing.Status -ne 'Stopped') {
  Write-Host "Stopping existing $serviceName..."
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}

# 3. Copy binary to Program Files (admin-only writable)
New-Item -ItemType Directory -Path $installDir -Force | Out-Null
Copy-Item -Path $builtExe -Destination $installedExe -Force
Write-Host "Installed binary: $installedExe"

# 4. Store AllowedSid in HKLM (admin-only writable)
New-Item -Path $regPath -Force | Out-Null
New-ItemProperty -Path $regPath -Name 'AllowedSid' -PropertyType String -Value $AllowedSid -Force | Out-Null
Write-Host "Authorized pipe SID: $AllowedSid"

# 5. Optional Ctrl+Alt+Del (SoftwareSASGeneration) policy
if ($EnableSas) {
  $sysPol = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  New-Item -Path $sysPol -Force | Out-Null
  New-ItemProperty -Path $sysPol -Name 'SoftwareSASGeneration' -PropertyType DWord -Value 1 -Force | Out-Null
  Write-Host 'Enabled SoftwareSASGeneration=1 (allows services to send Ctrl+Alt+Del).'
} else {
  Write-Host 'Note: SoftwareSASGeneration was not modified. Pass -EnableSas if you want a Ctrl+Alt+Del button on the lock screen.'
}

# 6. Register or update the Windows Service
# Escape inner quotes for PowerShell 5.1 native-arg passing so sc.exe keeps spaces in Program Files intact.
$binPath = '\"' + $installedExe + '\" --service'
if ($existing) {
  & sc.exe config $serviceName binPath= $binPath start= auto obj= LocalSystem DisplayName= $displayName | Out-Null
} else {
  & sc.exe create $serviceName binPath= $binPath start= auto obj= LocalSystem DisplayName= $displayName | Out-Null
}
if ($LASTEXITCODE -ne 0) {
  throw "sc.exe failed with exit code $LASTEXITCODE"
}
& sc.exe description $serviceName $description | Out-Null
& sc.exe failure $serviceName reset= 86400 actions= restart/3000/restart/5000/restart/10000 | Out-Null

# 7. Start service
Start-Service -Name $serviceName
$st = (Get-Service -Name $serviceName).Status
Write-Host ''
Write-Host "Service '$serviceName' status: $st"
Write-Host 'It will provide console lock-screen remote desktop ONLY when no RDP session is connected.'
