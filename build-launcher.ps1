# Build the Windows launcher (Liquid Music.exe) with the C# compiler that ships with Windows.
# No Visual Studio, no .NET SDK, no NuGet required.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'csc.exe not found (this build needs Windows .NET Framework)' }

$out = Join-Path $root '琉璃音乐.exe'
$src = Join-Path $root 'launcher\Launcher.cs'
$ico = Join-Path $root 'assets\icon.ico'

$cargs = @(
  '/nologo',
  '/target:winexe',
  '/platform:anycpu',
  '/optimize',
  '/codepage:65001',
  '/r:System.dll',
  '/r:System.Drawing.dll',
  '/r:System.Windows.Forms.dll'
)
if (Test-Path $ico) { $cargs += '/win32icon:' + $ico }
$cargs += '/out:' + $out
$cargs += $src

& $csc @cargs
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }

$item = Get-Item $out
Write-Host ("Built: {0} ({1:N0} KB)" -f $item.FullName, ($item.Length / 1KB))
