<#
Copies the newest VM backup to this computer, verifies it, keeps a bounded history, and fails when the newest copy is
too old. Run it daily on a machine that is not the VM (see README.md). It only reads from the VM.

  pull-vm-backup.ps1 -SshHost ubuntu@<vm-address> -Destination D:\jarvis-vm-backups [-KeyFile <path>] [-Keep 14] [-MaxAgeHours 24]

The VM's host key must already be known (connect once by hand first); an unknown or changed key stops the copy.
#>
param(
  [Parameter(Mandatory = $true)][string]$SshHost,
  [Parameter(Mandatory = $true)][string]$Destination,
  [string]$KeyFile,
  [string]$RemoteDirectory = 'jarvis-backups',
  [ValidateRange(1, 1000)][int]$Keep = 14,
  [ValidateRange(1, 8760)][int]$MaxAgeHours = 24,
  [string]$SshCommand = 'ssh',
  [string]$ScpCommand = 'scp'
)
$ErrorActionPreference = 'Stop'
$pattern = '^jarvis-vm-(\d{8}T\d{6}Z)\.tgz$'
if ($SshHost -notmatch '^[A-Za-z0-9_][A-Za-z0-9_.@-]*$') { throw 'SshHost must look like user@host.' }
if ($RemoteDirectory -notmatch '^[A-Za-z0-9_./-]+$') { throw 'RemoteDirectory contains unsupported characters.' }
$options = @('-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20')
if ($KeyFile) { $options += @('-i', $KeyFile) }

# .NET instead of Get-FileHash, which Windows PowerShell cannot find when PowerShell 7 started it.
function Get-Sha256([string]$Path) {
  $stream = [IO.File]::OpenRead($Path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose(); $stream.Dispose() }
}

New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$Destination = (Resolve-Path -LiteralPath $Destination).ProviderPath
$listing = & $SshCommand @options $SshHost "cat $RemoteDirectory/latest.sha256"
if ($LASTEXITCODE -ne 0) { throw "Could not read the newest backup from the VM (exit code $LASTEXITCODE)." }
$expected, $name = ([string]($listing | Select-Object -First 1)).Trim() -split '\s+\*?', 2
# The name comes from another machine: accept only the exact form, so it can never leave the destination folder.
if ($name -notmatch $pattern) { throw 'The VM returned an unexpected backup name.' }
$created = [DateTime]::ParseExact($Matches[1], "yyyyMMdd'T'HHmmss'Z'", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal')
if ($expected -notmatch '^[0-9a-f]{64}$') { throw 'The VM returned an unexpected checksum.' }

$target = Join-Path $Destination $name
if (-not (Test-Path -LiteralPath $target)) {
  $partial = "$target.partial"
  try {
    & $ScpCommand @options "${SshHost}:$RemoteDirectory/$name" $partial
    if ($LASTEXITCODE -ne 0) { throw "The copy failed (exit code $LASTEXITCODE)." }
    if ((Get-Sha256 $partial) -ne $expected) { throw 'The copy does not match the checksum from the VM.' }
    Move-Item -LiteralPath $partial -Destination $target
  } finally {
    if (Test-Path -LiteralPath $partial) { Remove-Item -Force -LiteralPath $partial }
  }
  [IO.File]::WriteAllText("$target.sha256", "$expected  $name`n")
} elseif ((Get-Sha256 $target) -ne $expected) {
  throw "The local copy $name no longer matches its checksum."
}

$copies = @(Get-ChildItem -LiteralPath $Destination -File | Where-Object { $_.Name -match $pattern } | Sort-Object Name)
if ($copies.Count -gt $Keep) {
  foreach ($old in ($copies | Select-Object -First ($copies.Count - $Keep))) {
    Remove-Item -Force -LiteralPath $old.FullName
    if (Test-Path -LiteralPath "$($old.FullName).sha256") { Remove-Item -Force -LiteralPath "$($old.FullName).sha256" }
  }
}
$age = [Math]::Round(([DateTime]::UtcNow - $created).TotalHours, 1)
if ($age -gt $MaxAgeHours) { throw "The newest VM backup is $age hours old (limit $MaxAgeHours). Check jarvis-backup.timer on the VM." }
Write-Output "OK $name, $age hours old, checksum verified."
