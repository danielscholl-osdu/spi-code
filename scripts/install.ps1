# Copyright 2026, Daniel Scholl
# SPDX-License-Identifier: MIT
#
# Installs the newest SPI Code release on Windows x64, for the current user:
#   irm https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.ps1 | iex
# Set $env:SPI_CODE_NO_OPEN = '1' to install without opening the app.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $repo = 'danielscholl-osdu/spi-code'
  $publisher = 'Daniel Scholl'
  $uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ebf79690-99e3-5f65-8407-c6fb7ec3a36c'

  function Fail([string] $message) {
    throw "SPI Code install: $message"
  }

  function Fetch([string] $url, [string] $path) {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $path
  }

  if ($env:OS -ne 'Windows_NT') { Fail 'this script is for Windows. On macOS, run install.sh.' }
  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { Fail 'SPI Code needs Windows on x64.' }
  function Refuse-Running {
    if (Get-Process -Name 'SPI Code' -ErrorAction SilentlyContinue) {
      Fail 'SPI Code is running. Quit it, then run this again.'
    }
  }
  Refuse-Running

  $protocols = [Net.ServicePointManager]::SecurityProtocol
  $work = Join-Path ([IO.Path]::GetTempPath()) ("spi-code-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $work | Out-Null
  try {
    [Net.ServicePointManager]::SecurityProtocol = $protocols -bor [Net.SecurityProtocolType]::Tls12
    $manifest = Join-Path $work 'latest.yml'
    try { Fetch "https://github.com/$repo/releases/latest/download/latest.yml" $manifest }
    catch { Fail 'could not read the latest release from GitHub.' }
    $version = $null
    foreach ($line in Get-Content -LiteralPath $manifest) {
      if ($line -match '^version:\s*[''"]?([0-9]+\.[0-9]+\.[0-9]+)[''"]?\s*$') { $version = $Matches[1]; break }
    }
    if (-not $version) { Fail 'the latest release names no version.' }

    $file = "SPI-Code-$version-x64.exe"
    $base = "https://github.com/$repo/releases/download/v$version"
    $sums = Join-Path $work 'SHA256SUMS'
    $installer = Join-Path $work $file
    Write-Host "Downloading SPI Code $version"
    try { Fetch "$base/SHA256SUMS" $sums } catch { Fail "could not download SHA256SUMS for $version." }
    try { Fetch "$base/$file" $installer } catch { Fail "could not download $file." }

    $expected = $null
    foreach ($line in Get-Content -LiteralPath $sums) {
      $fields = $line.Trim() -split '\s+'
      if ($fields.Count -eq 2 -and $fields[1] -eq $file) { $expected = $fields[0].ToLowerInvariant() }
    }
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
    if (-not $expected -or $actual -ne $expected) { Fail "$file does not match SHA256SUMS. Nothing was installed." }

    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid') { Fail "$file has no valid signature ($($signature.Status)). Nothing was installed." }
    $signer = $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
    if ($signer -ne $publisher) { Fail "$file is signed by '$signer', not $publisher. Nothing was installed." }

    Refuse-Running
    $run = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
    if ($run.ExitCode -ne 0) { Fail "the installer stopped with exit code $($run.ExitCode)." }

    $entry = Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue
    if (-not $entry -or $entry.UninstallString -notmatch '^"([^"]+)"') { Fail 'the installer finished, but SPI Code is not registered.' }
    $app = Join-Path (Split-Path -Parent $Matches[1]) 'SPI Code.exe'
    if (-not (Test-Path -LiteralPath $app)) { Fail "the installer finished, but $app is missing." }
    if ($entry.DisplayVersion -ne $version) { Fail "the installer finished, but SPI Code $($entry.DisplayVersion) is installed, not $version." }

    Write-Host "Installed SPI Code $version in $(Split-Path -Parent $app)"
    if ($env:SPI_CODE_NO_OPEN -ne '1') { Start-Process -FilePath $app }
  }
  finally {
    [Net.ServicePointManager]::SecurityProtocol = $protocols
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}
