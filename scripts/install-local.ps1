param(
  [string]$InstallDir = "D:\Program Files\SearchToolkit",
  [string]$DataDir = "D:\ProgramData\SearchToolkit",
  [switch]$StopRunning
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$DataDir = [IO.Path]::GetFullPath($DataDir).TrimEnd('\')
if (-not [IO.Path]::GetFileName($InstallDir) -or $InstallDir.Length -le 3) { throw "Invalid installation directory" }
if ((Test-Path -LiteralPath $InstallDir) -and
    ((Get-Item -LiteralPath $InstallDir).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw "InstallDir must point directly to the application directory"
}
if ($DataDir -eq $InstallDir -or $DataDir.StartsWith("$InstallDir\", [StringComparison]::OrdinalIgnoreCase)) {
  throw "Keep runtime data outside the application directory"
}

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "logs") -Force | Out-Null

# Restrict runtime data directory strictly to current user SID (avoids domain/local username collisions; matches mcp-hub-ctl owner-only DACL invariant).
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls $DataDir /inheritance:r /grant:r "*${currentSid}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed for $DataDir (exit $LASTEXITCODE)" }

# Stage the complete runtime layout in a sibling directory before touching $InstallDir.
$parentDir = Split-Path -Parent $InstallDir
New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
$stagingDir = Join-Path $parentDir (".SearchToolkit.staging-" + [Guid]::NewGuid().ToString("N"))
$backupDir = Join-Path $parentDir (".SearchToolkit.prev-" + [Guid]::NewGuid().ToString("N"))

function Get-Sha256Hex([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($Path)
    try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "").ToLowerInvariant() }
    finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
}

function Normalize-InstallPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
  try { return [IO.Path]::GetFullPath($Path.Trim()).TrimEnd('\') }
  catch { return "" }
}

function Find-RunningInstallProcesses([string]$TargetDir) {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.Replace('/', '\').IndexOf("$TargetDir\dist\src\", [StringComparison]::OrdinalIgnoreCase) -ge 0
  }
}

try {
  New-Item -ItemType Directory -Path $stagingDir | Out-Null
  Write-Host "[search-toolkit] Building production TypeScript directly into a fresh directory..."
  Push-Location -LiteralPath $RepoRoot
  try {
    npm run build -- --outDir (Join-Path $stagingDir "dist")
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    $pkg = Get-Content -LiteralPath (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
    $rawCommit = git rev-parse --short HEAD 2>$null
    $commit = if ($rawCommit) { "$rawCommit".Trim() } else { "unknown" }
    if ($rawCommit -and (git status --porcelain)) { $commit += "-dirty" }
  } finally {
    Pop-Location
  }

  $skillsDir = Join-Path $stagingDir "skills"
  New-Item -ItemType Directory -Path $skillsDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $RepoRoot "skills\search-toolkit") -Destination $skillsDir -Recurse
  foreach ($file in @("package.json", "package-lock.json", "config.example.json")) {
    Copy-Item -LiteralPath (Join-Path $RepoRoot $file) -Destination $stagingDir
  }

  $files = [ordered]@{}
  foreach ($file in (Get-ChildItem -LiteralPath $stagingDir -File -Recurse | Sort-Object FullName)) {
    $name = $file.FullName.Substring($stagingDir.Length + 1).Replace('\', '/')
    $files[$name] = Get-Sha256Hex $file.FullName
  }
  foreach ($entry in $pkg.bin.PSObject.Properties.Value) {
    if (-not $files.Contains($entry)) { throw "Missing built entry point $entry" }
  }
  Write-Host "[search-toolkit] Installing locked production dependencies into staging..."
  Push-Location -LiteralPath $stagingDir
  try {
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
  } finally {
    Pop-Location
  }
  $receipt = [ordered]@{
    app = "search-toolkit"
    version = $pkg.version
    commit = $commit
    installedAt = (Get-Date).ToString("o")
    sourceRepo = $RepoRoot
    installDir = $InstallDir
    dataDir = $DataDir
    files = $files
  }
  $receiptPath = Join-Path $stagingDir "installation.json"
  [System.IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 5) + "`n", [System.Text.UTF8Encoding]::new($false))

  $running = @(Find-RunningInstallProcesses $InstallDir)
  $stoppedViaHub = $false
  if ($running.Count -gt 0) {
    if (-not $StopRunning) { throw "Active installation detected. Stop it first or pass -StopRunning for McpHub." }
    $mcpHubCtl = (Get-Command mcp-hub-ctl -CommandType Application).Source
    $status = & $mcpHubCtl status --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $running.Count -ne 1 -or $status.services.'search-toolkit'.pid -ne $running[0].ProcessId) {
      throw "Close unmanaged Search Toolkit processes before replacing this installation."
    }
    & $mcpHubCtl stop search-toolkit
    if ($LASTEXITCODE -ne 0) { throw "McpHub could not stop Search Toolkit" }
    $stoppedViaHub = $true
  }

  $swapped = $false
  $backedUp = $false
  try {
    if (Test-Path -LiteralPath $InstallDir) {
      [IO.Directory]::Move($InstallDir, $backupDir)
      $backedUp = $true
    }
    [IO.Directory]::Move($stagingDir, $InstallDir)
    $swapped = $true
    if ($stoppedViaHub) {
      & $mcpHubCtl restart search-toolkit --wait
      if ($LASTEXITCODE -ne 0) { throw "McpHub could not start a healthy Search Toolkit service" }
    } else {
      $smokeVersion = & node (Join-Path $InstallDir 'dist\src\cli.js') --version
      if ($LASTEXITCODE -ne 0 -or -not "$smokeVersion".Trim()) {
        throw "Installed CLI self-check (--version) failed (exit $LASTEXITCODE)"
      }
    }
  } catch {
    $failure = $_.Exception.Message
    if ($swapped) {
      if ($stoppedViaHub) {
        & $mcpHubCtl stop search-toolkit
        if ($LASTEXITCODE -ne 0) { throw "$failure. Cannot stop replacement. Previous installation kept at $backupDir" }
      }
      [IO.Directory]::Move($InstallDir, $stagingDir)
    }
    if ($backedUp) { [IO.Directory]::Move($backupDir, $InstallDir) }
    if ($stoppedViaHub) {
      & $mcpHubCtl restart search-toolkit --wait
      if ($LASTEXITCODE -ne 0) { throw "$failure. Previous service also failed to start." }
    }
    throw "Installation failed. $failure"
  }
  if ($backedUp) { Write-Host "[search-toolkit] Previous installation kept at $backupDir" }
  $normalizedBackupDir = Normalize-InstallPath $backupDir
  $olderBackups = @(
    Get-ChildItem -LiteralPath $parentDir -Directory -Force |
      Where-Object {
        if ($_.Name -notmatch '^\.SearchToolkit\.prev-[a-f0-9]{32}$') { return $false }
        if (($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
        $candidatePath = Normalize-InstallPath $_.FullName
        if (-not $candidatePath -or [string]::Equals($candidatePath, $normalizedBackupDir, [StringComparison]::OrdinalIgnoreCase)) {
          return $false
        }
        $candidateReceiptPath = Join-Path $_.FullName "installation.json"
        if (-not (Test-Path -LiteralPath $candidateReceiptPath -PathType Leaf)) { return $false }
        try {
          $candidateReceiptItem = Get-Item -LiteralPath $candidateReceiptPath -Force
          if (($candidateReceiptItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
          $candidateReceipt = Get-Content -LiteralPath $candidateReceiptPath -Raw | ConvertFrom-Json
          $candidateInstallDir = Normalize-InstallPath ([string]$candidateReceipt.installDir)
          return (-not [string]::IsNullOrEmpty($candidateInstallDir)) -and
            [string]::Equals($candidateInstallDir, $InstallDir, [StringComparison]::OrdinalIgnoreCase)
        } catch {
          return $false
        }
      } |
      Sort-Object LastWriteTimeUtc -Descending
  )
  $keepOlderCount = if ($backedUp) { 1 } else { 2 }
  foreach ($oldBackup in ($olderBackups | Select-Object -Skip $keepOlderCount)) {
    try {
      Remove-Item -LiteralPath $oldBackup.FullName -Recurse -Force
    } catch {
      Write-Warning "[search-toolkit] Could not remove old backup $($oldBackup.FullName): $($_.Exception.Message)"
    }
  }
} finally {
  if ((Test-Path -LiteralPath $stagingDir) -and
      (Split-Path -Parent (Resolve-Path -LiteralPath $stagingDir).Path) -eq $parentDir -and
      (Split-Path -Leaf $stagingDir) -match '^\.SearchToolkit\.staging-[a-f0-9]{32}$') {
    Remove-Item -LiteralPath $stagingDir -Recurse -Force
  }
}

Write-Host "[search-toolkit] Installed v$($pkg.version) ($commit) -> $InstallDir"
