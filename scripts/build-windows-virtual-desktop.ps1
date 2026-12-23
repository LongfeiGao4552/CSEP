[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'The virtual desktop helper must be built on Windows.' }
if (-not (Test-Path -LiteralPath $OutputDirectory)) {
    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
}
$directory = Get-Item -LiteralPath $OutputDirectory
if ($directory -isnot [System.IO.DirectoryInfo]) { throw 'An output directory is required.' }

$hostOutput = Join-Path $directory.FullName 'csep-virtual-desktop.exe'
$workerOutput = Join-Path $directory.FullName 'csep-virtual-desktop-worker.exe'

$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    throw 'Windows .NET Framework C# compiler (csc.exe) was not found.'
}
$wpfDir = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/WPF'
$uiaClientDll = Join-Path $wpfDir 'UIAutomationClient.dll'
$uiaTypesDll = Join-Path $wpfDir 'UIAutomationTypes.dll'
$windowsBaseDll = Join-Path $wpfDir 'WindowsBase.dll'
foreach ($dll in @($uiaClientDll, $uiaTypesDll, $windowsBaseDll)) {
    if (-not (Test-Path -LiteralPath $dll)) {
        throw "Required Windows .NET UI Automation assembly not found: $dll"
    }
}
$source = Join-Path $PSScriptRoot '../native/windows-virtual-desktop'
$sources = @('Program.cs', 'InSessionWorker.cs', 'ChildSessionHost.cs') | ForEach-Object {
    (Resolve-Path -LiteralPath (Join-Path $source $_)).Path
}

$refs = @(
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    '/r:System.Web.Extensions.dll',
    '/r:Microsoft.CSharp.dll',
    "/r:$uiaClientDll",
    "/r:$uiaTypesDll",
    "/r:$windowsBaseDll"
)

# Host binary (/target:exe) for CLI probe and stdio JSON-RPC launched with windowsHide: true.
& $compiler /nologo /target:exe /platform:x64 /optimize+ @refs "/out:$hostOutput" @sources
if ($LASTEXITCODE -ne 0) { throw 'Virtual desktop host helper compilation failed.' }

# In-session worker binary (/target:winexe) so Windows Terminal / console window never pops up inside the child session.
& $compiler /nologo /target:winexe /platform:x64 /optimize+ @refs "/out:$workerOutput" @sources
if ($LASTEXITCODE -ne 0) { throw 'Virtual desktop worker helper compilation failed.' }

Write-Output $hostOutput
Write-Output $workerOutput
