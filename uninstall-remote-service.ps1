<#
  Convenience wrapper to uninstall the RiSriGPT Remote Desktop Windows Service.
#>
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $root 'install-remote-service.ps1') -Remove
