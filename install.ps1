# uni-memory CLI bootstrap installer for Windows (Windows PowerShell 5.1+ / PowerShell 7+)
#
# Usage:
#   Remote (recommended, bypasses execution policy):
#     irm https://raw.githubusercontent.com/JosephusZhou/uni-memory/main/install.ps1 | iex
#   Local (from a cloned repository):
#     powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#     powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --link
#
# Optional environment variables:
#   UNI_MEMORY_REPO      Git repository URL (default https://github.com/JosephusZhou/uni-memory.git)
#   UNI_MEMORY_REF       Branch or tag (default main)
#   UNI_MEMORY_HOME      CLI install directory (default ~\.local\share\uni-memory)
#   UNI_MEMORY_BIN_DIR   Shim directory (default ~\.local\bin)
#   UNI_MEMORY_REMOTE    Set to 1 to force a remote install even when running from a file
#
# NOTE: This file is intentionally ASCII-only with no BOM. Windows PowerShell 5.1
# decodes BOM-less scripts with the system ANSI code page (non-ASCII text would be
# garbled), while `irm ... | iex` keeps a leading BOM and then fails to execute the
# script. ASCII works in every combination of local file, piped execution and
# PowerShell version.
#
# Unlike install.sh this script cannot rely on symlinks (they require admin rights or
# Developer Mode on Windows). It writes two shims into UNI_MEMORY_BIN_DIR instead:
#   uni-memory.cmd  for PowerShell / cmd.exe
#   uni-memory      for Git Bash / MSYS2 (POSIX sh)

$ErrorActionPreference = 'Continue'

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

function Die {
  param([string]$Message)
  throw ('[ERROR] ' + $Message)
}

function Get-FullPath {
  param([string]$Path)
  $full = [System.IO.Path]::GetFullPath($Path)
  $trimmed = $full.TrimEnd('\', '/')
  if ($trimmed -match '^[A-Za-z]:$') { $trimmed = $trimmed + '\' }
  return $trimmed
}

function Test-SamePath {
  param([string]$Left, [string]$Right)
  try {
    $l = Get-FullPath $Left
    $r = Get-FullPath $Right
    return [string]::Equals($l, $r, [System.StringComparison]::OrdinalIgnoreCase)
  } catch {
    return $false
  }
}

# Deletes a file or directory. Reparse points (symlinks/junctions) are removed
# without touching whatever they point to.
function Remove-PathSafe {
  param([string]$Path)
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    if ($item.PSIsContainer) {
      [System.IO.Directory]::Delete($Path, $false)
    } else {
      [System.IO.File]::Delete($Path)
    }
    return
  }
  Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
}

function Write-TextFile {
  param(
    [string]$Path,
    [string]$Content,
    [System.Text.Encoding]$Encoding
  )
  if (-not $Encoding) {
    $Encoding = New-Object System.Text.UTF8Encoding($false)
  }
  [System.IO.File]::WriteAllText($Path, $Content, $Encoding)
}

function Test-Ascii {
  param([string]$Text)
  return ($Text -notmatch '[^\x00-\x7F]')
}

# Builds a path relative to a directory. Returns $null when the two paths are on
# different drives and therefore cannot be expressed relatively.
function Get-RelativePath {
  param([string]$FromDir, [string]$ToPath)
  $from = Get-FullPath $FromDir
  $to = Get-FullPath $ToPath
  $fromParts = $from.Split('\')
  $toParts = $to.Split('\')
  $fromIsUnc = $from.StartsWith('\\')
  $toIsUnc = $to.StartsWith('\\')
  if ($fromIsUnc -ne $toIsUnc) { return $null }
  if ($fromIsUnc) {
    # ".." cannot cross a UNC share boundary, so only relative paths within
    # the same \\server\share root are valid.
    if ($fromParts.Length -lt 4 -or $toParts.Length -lt 4) { return $null }
    if (-not [string]::Equals($fromParts[2], $toParts[2], [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not [string]::Equals($fromParts[3], $toParts[3], [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
  } elseif (-not [string]::Equals($fromParts[0], $toParts[0], [System.StringComparison]::OrdinalIgnoreCase)) {
    return $null
  }
  $common = 0
  while ($common -lt $fromParts.Length -and $common -lt $toParts.Length -and
         [string]::Equals($fromParts[$common], $toParts[$common], [System.StringComparison]::OrdinalIgnoreCase)) {
    $common = $common + 1
  }
  if ($common -eq 0) { return $null }
  $parts = @()
  for ($i = $common; $i -lt $fromParts.Length; $i = $i + 1) { $parts += '..' }
  for ($i = $common; $i -lt $toParts.Length; $i = $i + 1) { $parts += $toParts[$i] }
  if ($parts.Length -eq 0) { return '.' }
  return ($parts -join '\')
}

# cmd.exe decodes .cmd files with the system ANSI code page, not UTF-8.
function Get-AnsiEncoding {
  $codePage = 0
  try {
    $codePage = [int](Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Nls\CodePage' -Name 'ACP' -ErrorAction Stop).ACP
  } catch {
    $codePage = 0
  }
  if ($codePage -le 0) {
    try {
      $codePage = [System.Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage
    } catch {
      $codePage = 0
    }
  }
  if ($codePage -le 0) { $codePage = 1252 }
  try {
    return [System.Text.Encoding]::GetEncoding($codePage)
  } catch {
    # PowerShell 7 normally registers the legacy code pages provider already;
    # register it explicitly if a trimmed host has not.
    try {
      [System.Text.Encoding]::RegisterProvider([System.Text.CodePagesEncodingProvider]::Instance)
      return [System.Text.Encoding]::GetEncoding($codePage)
    } catch {
      return (New-Object System.Text.UTF8Encoding($false))
    }
  }
}

function Test-PathListContains {
  param([string]$PathList, [string]$Dir)
  if (-not $PathList) { return $false }
  $target = Get-FullPath $Dir
  foreach ($raw in $PathList.Split(';')) {
    $entry = $raw.Trim().Trim('"')
    if (-not $entry) { continue }
    if ($entry -match '%[^%]+%') {
      $entry = [System.Environment]::ExpandEnvironmentVariables($entry)
    }
    try {
      if ([string]::Equals((Get-FullPath $entry), $target, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
      }
    } catch { }
  }
  return $false
}

# Builds the path expressions used inside the shims.
#
# Relative paths are preferred because they let both shims use their own
# location ("%~dp0" / "$(dirname "$0")") and therefore avoid embedding the
# user's profile path in the file. That keeps uni-memory.cmd pure ASCII in
# normal installs even when the profile path contains non-ASCII characters.
function Get-ShimEntryReference {
  param([string]$BinDir, [string]$Entry)
  $rel = Get-RelativePath $BinDir $Entry
  if ($null -ne $rel) {
    $posixRel = $rel.Replace('\', '/')
    if (-not $posixRel.StartsWith('/')) {
      $posixRel = '/' + $posixRel
    }
    return [pscustomobject]@{
      # "%~dp0" is resolved by cmd.exe at run time, so the profile path never
      # has to be decoded from the batch file. Percent signs inside the
      # relative part still need doubling.
      Cmd = ('%~dp0' + $rel.Replace('%', '%%'))
      Sh  = ('"$(dirname "$0")"' + "'" + $posixRel.Replace("'", "'\''") + "'")
    }
  }
  $posix = $Entry.Replace('\', '/')
  return [pscustomobject]@{
    Cmd = $Entry.Replace('%', '%%')
    Sh  = ("'" + $posix.Replace("'", "'\''") + "'")
  }
}

function Invoke-GitAt {
  param(
    [string]$WorkDir,
    [string[]]$GitArgs,
    [switch]$AllowFail,
    [switch]$Quiet
  )
  if ($WorkDir) {
    $allArgs = @('-C', $WorkDir) + $GitArgs
  } else {
    $allArgs = $GitArgs
  }
  if ($Quiet) {
    $output = & git @allArgs 2>$null
  } else {
    $output = & git @allArgs
  }
  $code = $LASTEXITCODE
  $text = (($output | ForEach-Object { "$_" }) -join "`n").Trim()
  if ($code -ne 0 -and -not $AllowFail) {
    $detail = ''
    if ($text) { $detail = "`n" + $text }
    Die ('git ' + ($GitArgs -join ' ') + ' failed (exit ' + $code + ').' + $detail)
  }
  return [pscustomobject]@{ Code = $code; Output = $text }
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------

$HelpText = @'
uni-memory CLI installer for Windows

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 [options]
  irm https://raw.githubusercontent.com/JosephusZhou/uni-memory/main/install.ps1 | iex

Options:
  --link           Developer mode: use the local source directory directly (no copy).
                   The CLI keeps working from the source tree, so edits apply live.
  --add-to-path    Append the shim directory to the current user's PATH (persistent).
                   Without this flag the installer only prints instructions.
  -h, --help       Show this help.

Environment variables:
  UNI_MEMORY_REPO      Git repository URL
                       (default https://github.com/JosephusZhou/uni-memory.git)
  UNI_MEMORY_REF       Branch or tag (default main)
  UNI_MEMORY_HOME      CLI install directory (default %USERPROFILE%\.local\share\uni-memory)
  UNI_MEMORY_BIN_DIR   Shim directory (default %USERPROFILE%\.local\bin)
  UNI_MEMORY_REMOTE    Set to 1 to force a remote install when running from a file

Notes:
  - Remote mode requires git; both modes require Node.js >= 18.
  - On Windows the CLI is exposed through uni-memory.cmd (PowerShell / cmd.exe)
    and uni-memory (Git Bash) instead of a symlink.
  - After installing, run: uni-memory install -g
  - After upgrading an existing install, run: uni-memory update -g
  - Repository: https://github.com/JosephusZhou/uni-memory
'@

$LinkMode = $false
$AddToPath = $false
$ShowHelp = $false
foreach ($arg in $args) {
  $a = [string]$arg
  if ($a -eq '--link' -or $a -eq '-link') {
    $LinkMode = $true
  } elseif ($a -eq '--add-to-path' -or $a -eq '-add-to-path' -or $a -eq '--addtopath' -or $a -eq '-addtopath') {
    $AddToPath = $true
  } elseif ($a -eq '-h' -or $a -eq '-help' -or $a -eq '--help') {
    $ShowHelp = $true
  } else {
    Die ('Unknown argument: ' + $a + '. Run with --help for usage.')
  }
}

if ($ShowHelp) {
  Write-Host $HelpText
  return
}

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

$Repo = 'https://github.com/JosephusZhou/uni-memory.git'
if ($env:UNI_MEMORY_REPO) { $Repo = $env:UNI_MEMORY_REPO }

$Ref = 'main'
if ($env:UNI_MEMORY_REF) { $Ref = $env:UNI_MEMORY_REF }

$UserHome = $env:USERPROFILE
if (-not $UserHome) { $UserHome = $HOME }
if (-not $UserHome) { Die 'Cannot determine your user profile directory.' }

$InstallHome = $env:UNI_MEMORY_HOME
if (-not $InstallHome) { $InstallHome = Join-Path $UserHome '.local\share\uni-memory' }

$BinDir = $env:UNI_MEMORY_BIN_DIR
if (-not $BinDir) { $BinDir = Join-Path $UserHome '.local\bin' }

try {
  $InstallHome = Get-FullPath $InstallHome
} catch {
  Die ('Invalid UNI_MEMORY_HOME: ' + $_.Exception.Message)
}
try {
  $BinDir = Get-FullPath $BinDir
} catch {
  Die ('Invalid UNI_MEMORY_BIN_DIR: ' + $_.Exception.Message)
}

# ---------------------------------------------------------------------------
# 1. Node.js >= 18
# ---------------------------------------------------------------------------

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Die 'Node.js was not found in PATH. Install Node.js >= 18 first: https://nodejs.org/'
}

$nodeVersion = ''
try {
  $nodeVersion = (& node --version 2>$null | ForEach-Object { "$_" }) -join ''
} catch {
  $nodeVersion = ''
}
$nodeVersion = $nodeVersion.Trim()
if ($nodeCommand.CommandType -eq 'Application' -and $LASTEXITCODE -ne 0) {
  Die 'Failed to run node --version. Make sure Node.js >= 18 is installed and on PATH.'
}
if (-not $nodeVersion) {
  Die 'Failed to run node --version. Make sure Node.js >= 18 is installed and on PATH.'
}
if ($nodeVersion -notmatch '^v(\d+)\.') {
  Die ('Unrecognized Node.js version: ' + $nodeVersion)
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 18) {
  Die ('Node.js >= 18 is required. Current version: ' + $nodeVersion)
}

# Was there a working install before this run? Decides install -g vs update -g at the end.
$previousVersion = ''
$previousEntry = Join-Path $InstallHome 'bin\uni-memory.mjs'
if (Test-Path -LiteralPath $previousEntry -PathType Leaf) {
  try {
    $previousVersion = ((& node $previousEntry --version 2>$null | ForEach-Object { "$_" }) -join '').Trim()
  } catch {
    $previousVersion = ''
  }
}
# Already wired into agents (global skill source exists) -> refreshing is enough, no need to install -g again.
$wasWired = Test-Path -LiteralPath (Join-Path $UserHome '.agents\skills\uni-memory') -PathType Container

# ---------------------------------------------------------------------------
# 2. Local source tree or remote clone
# ---------------------------------------------------------------------------

$LocalSrc = $null
if ($env:UNI_MEMORY_REMOTE -ne '1' -and $PSScriptRoot) {
  try {
    $candidate = Get-FullPath $PSScriptRoot
    $candidateEntry = Join-Path $candidate 'bin\uni-memory.mjs'
    $candidatePkg = Join-Path $candidate 'package.json'
    if ((Test-Path -LiteralPath $candidateEntry -PathType Leaf) -and (Test-Path -LiteralPath $candidatePkg -PathType Leaf)) {
      $LocalSrc = $candidate
    }
  } catch { }
}

$TargetDir = $null

if ($LocalSrc) {
  if ($LinkMode) {
    $TargetDir = $LocalSrc
    Write-Host ('-> Developer link mode, using local source directly: ' + $TargetDir)
  } elseif (Test-SamePath $InstallHome $LocalSrc) {
    $TargetDir = $LocalSrc
    Write-Host ('-> Target directory equals local source, skipping copy: ' + $TargetDir)
  } else {
    $parentDir = Split-Path -Parent $InstallHome
    if ($parentDir) {
      New-Item -ItemType Directory -Path $parentDir -Force -ErrorAction Stop | Out-Null
    }
    $stagingDir = $InstallHome + '.tmp.' + $PID
    Remove-PathSafe $stagingDir
    try {
      New-Item -ItemType Directory -Path $stagingDir -Force -ErrorAction Stop | Out-Null
      $copyItems = @('package.json', 'bin', 'src', 'skill', 'assets', 'install.sh', 'install.ps1', 'README.md', 'LICENSE')
      foreach ($name in $copyItems) {
        $sourceItem = Join-Path $LocalSrc $name
        if (Test-Path -LiteralPath $sourceItem) {
          Copy-Item -LiteralPath $sourceItem -Destination $stagingDir -Recurse -Force -ErrorAction Stop
        }
      }
      Remove-PathSafe $InstallHome
      [System.IO.Directory]::Move($stagingDir, $InstallHome)
    } catch {
      if (Test-Path -LiteralPath $stagingDir) { Remove-PathSafe $stagingDir }
      Die ('Failed to copy the local source to ' + $InstallHome + ': ' + $_.Exception.Message)
    }
    $TargetDir = $InstallHome
    Write-Host ('-> Installed from local source to ' + $TargetDir)
  }
} else {
  $gitCommand = Get-Command git -ErrorAction SilentlyContinue
  if (-not $gitCommand) {
    Die 'Git was not found in PATH. A remote install requires Git for Windows: https://git-scm.com/download/win'
  }

  $gitDir = Join-Path $InstallHome '.git'
  if (Test-Path -LiteralPath $gitDir -PathType Container) {
    Write-Host ('-> Updating existing install: ' + $InstallHome + ' (' + $Ref + ')')
    Invoke-GitAt $InstallHome @('fetch', '--tags', '--prune', 'origin') | Out-Null
    Invoke-GitAt $InstallHome @('fetch', '--depth', '1', 'origin', $Ref) -AllowFail -Quiet | Out-Null
    $remoteRef = 'refs/remotes/origin/' + $Ref
    $hasRemoteRef = (Invoke-GitAt $InstallHome @('show-ref', '--verify', '--quiet', $remoteRef) -AllowFail -Quiet).Code -eq 0
    if ($hasRemoteRef) {
      Invoke-GitAt $InstallHome @('checkout', '-B', $Ref, ('origin/' + $Ref)) | Out-Null
    } else {
      Invoke-GitAt $InstallHome @('checkout', $Ref) | Out-Null
    }
    $isBranch = (Invoke-GitAt $InstallHome @('symbolic-ref', '-q', 'HEAD') -AllowFail -Quiet).Code -eq 0
    if ($isBranch) {
      Invoke-GitAt $InstallHome @('pull', '--ff-only', 'origin', $Ref) | Out-Null
    }
  } else {
    Write-Host ('-> Cloning ' + $Repo + ' (' + $Ref + ') to ' + $InstallHome)
    $parentDir = Split-Path -Parent $InstallHome
    if ($parentDir) {
      New-Item -ItemType Directory -Path $parentDir -Force -ErrorAction Stop | Out-Null
    }
    Remove-PathSafe $InstallHome
    Invoke-GitAt '' @('clone', '--branch', $Ref, '--depth', '1', '--no-single-branch', $Repo, $InstallHome) | Out-Null
  }
  $TargetDir = $InstallHome
}

$Entry = Join-Path $TargetDir 'bin\uni-memory.mjs'
if (-not (Test-Path -LiteralPath $Entry -PathType Leaf)) {
  Die ('Incomplete install: missing ' + $Entry)
}
$EntryFull = Get-FullPath $Entry

# ---------------------------------------------------------------------------
# 3. Shims (replace the symlink used by install.sh)
# ---------------------------------------------------------------------------

New-Item -ItemType Directory -Path $BinDir -Force -ErrorAction Stop | Out-Null

$CmdShim = Join-Path $BinDir 'uni-memory.cmd'
$ShShim = Join-Path $BinDir 'uni-memory'

# Remove an existing symlink/shim first: writing through a leftover symlink from
# install.sh would overwrite bin\uni-memory.mjs instead of replacing the link.
Remove-PathSafe $CmdShim
Remove-PathSafe $ShShim

$shimRef = Get-ShimEntryReference $BinDir $EntryFull

$cmdContent = "@echo off`r`nnode `"$($shimRef.Cmd)`" %*`r`n"
if (Test-Ascii $cmdContent) {
  Write-TextFile $CmdShim $cmdContent
} else {
  # cmd.exe reads .cmd files using the system ANSI code page (e.g. GBK on a
  # Chinese system). Writing UTF-8 here would corrupt non-ASCII paths.
  $ansiEncoding = Get-AnsiEncoding
  $roundTrip = $ansiEncoding.GetString($ansiEncoding.GetBytes($cmdContent))
  if ($roundTrip -ne $cmdContent) {
    Write-Host '[WARN] Some characters in the shim path cannot be represented by the system ANSI code page.'
    Write-Host '       If the shim fails to start, reinstall with ASCII-only UNI_MEMORY_HOME / UNI_MEMORY_BIN_DIR paths.'
  }
  Write-TextFile $CmdShim $cmdContent $ansiEncoding
}

$shContent = "#!/bin/sh`nexec node $($shimRef.Sh) `"`$@`"`n"
Write-TextFile $ShShim $shContent

# ---------------------------------------------------------------------------
# 4. Verify and report
# ---------------------------------------------------------------------------

$versionOutput = & $CmdShim --version
$versionExit = $LASTEXITCODE
if ($versionExit -ne 0) {
  Die ('The installed shim failed to run. Try manually: node "' + $EntryFull + '" --version')
}
$version = (($versionOutput | ForEach-Object { "$_" }) -join "`n").Trim()
if (-not $version) { $version = 'unknown' }

if ($previousVersion -and $previousVersion -ne $version) {
  Write-Host ('[OK] uni-memory v' + $previousVersion + ' -> v' + $version + ' upgraded: ' + $CmdShim + ' -> ' + $EntryFull)
} elseif ($previousVersion) {
  Write-Host ('[OK] uni-memory v' + $version + ' reinstalled (same version): ' + $CmdShim + ' -> ' + $EntryFull)
} else {
  Write-Host ('[OK] uni-memory v' + $version + ' installed: ' + $CmdShim + ' -> ' + $EntryFull)
}

$sessionHasBin = Test-PathListContains $env:Path $BinDir
$persistentHasBin = Test-PathListContains ([System.Environment]::GetEnvironmentVariable('Path', 'User')) $BinDir
if (-not $persistentHasBin) {
  $persistentHasBin = Test-PathListContains ([System.Environment]::GetEnvironmentVariable('Path', 'Machine')) $BinDir
}

$addedToPath = $false
if (-not $sessionHasBin -and -not $persistentHasBin) {
  if ($AddToPath) {
    $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not $userPath) { $userPath = '' }
    $userPath = $userPath.TrimEnd(';')
    if ($userPath) {
      $newUserPath = $userPath + ';' + $BinDir
    } else {
      $newUserPath = $BinDir
    }
    [System.Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
    $addedToPath = $true
    Write-Host ''
    Write-Host ('[OK] Added ' + $BinDir + ' to your user PATH. Open a new terminal to use it.')
  } else {
    Write-Host ''
    Write-Host ('[WARN] ' + $BinDir + ' is not in PATH. Choose one of these options:')
    Write-Host '  1. Re-run this installer with --add-to-path'
    Write-Host '  2. Run this in PowerShell, then open a new terminal:'
    Write-Host ("     [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';" + $BinDir + "', 'User')")
    Write-Host '  3. Settings > System > About > Advanced system settings > Environment Variables'
    Write-Host ('  The shim is available at: ' + $CmdShim)
  }
} elseif (-not $sessionHasBin) {
  Write-Host ''
  Write-Host ('[INFO] ' + $BinDir + ' is already in your persistent PATH; open a new terminal to use it.')
}

Write-Host ''
Write-Host 'Next steps:'
if (-not $sessionHasBin -and ($persistentHasBin -or $addedToPath)) {
  Write-Host '  0. Open a new terminal so PATH changes take effect.'
} elseif (-not $sessionHasBin) {
  Write-Host '  0. Add the directory to PATH (see above), then open a new terminal.'
}
if ($previousVersion -and $wasWired) {
  Write-Host ('  1. Run `uni-memory update -g` to refresh the global skill and prompt blocks to v' + $version + '.')
  Write-Host '  2. Projects already initialized need no re-init; run `uni-memory init` only for new projects.'
  Write-Host '  3. Optional: run `uni-memory doctor -g` to verify the global wiring.'
} else {
  Write-Host '  1. Run `uni-memory install -g` to wire the global skill and prompts into detected agents.'
  Write-Host '  2. Run `uni-memory init` inside a project to create docs/memory/.'
}
