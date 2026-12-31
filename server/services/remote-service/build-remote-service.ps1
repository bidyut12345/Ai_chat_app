<#
  Compiles RiSriGPTRemoteService.cs into RiSriGPTRemoteService.exe using the stock
  .NET Framework 4.x csc.exe (zero external SDK or NuGet dependencies).
#>
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $dir 'RiSriGPTRemoteService.cs'
$out = Join-Path $dir 'RiSriGPTRemoteService.exe'

$csc = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) {
  throw 'Could not find .NET Framework 4.x csc.exe.'
}
if (-not (Test-Path $src)) {
  throw "Missing source file: $src"
}

Write-Host "Compiling $src -> $out"
& $csc /nologo /target:exe /optimize+ /platform:x64 /out:$out `
  /reference:System.dll `
  /reference:System.Drawing.dll `
  /reference:System.ServiceProcess.dll `
  /reference:System.Windows.Forms.dll `
  $src

if ($LASTEXITCODE -ne 0) {
  throw "csc.exe failed with exit code $LASTEXITCODE"
}
Write-Host "Built: $out ($((Get-Item $out).Length) bytes)"
