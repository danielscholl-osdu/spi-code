// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const version = "1.2.3";
const shellScript = fileURLToPath(new URL("./install.sh", import.meta.url));
const powershellScript = fileURLToPath(new URL("./install.ps1", import.meta.url));
const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

let root = "";

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function writeStub(bin: string, name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spi-install-"));
});

afterEach(() => {
  if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === "darwin")("install.sh", () => {
  let dest = "";
  let fixtures = "";
  let bin = "";

  function appWith(dir: string, marker: string) {
    mkdirSync(join(dir, "SPI Code.app", "Contents"), { recursive: true });
    writeFileSync(join(dir, "SPI Code.app", "Contents", "marker"), marker);
  }

  const installed = () => readFileSync(join(dest, "SPI Code.app", "Contents", "marker"), "utf8");
  const leftovers = () => readdirSync(dest).filter((name) => name.startsWith(".spi-code-install."));

  function run(env: Record<string, string> = {}) {
    return spawnSync("bash", [shellScript], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin`,
        HOME: root,
        FIXTURES: fixtures,
        COUNTS: root,
        SPI_CODE_INSTALL_DIR: dest,
        SPI_CODE_NO_OPEN: "1",
        STUB_TEAM: "UPFKZ3V7LY",
        ...env,
      },
    });
  }

  beforeEach(() => {
    dest = join(root, "Applications");
    fixtures = join(root, "release");
    bin = join(root, "bin");
    for (const dir of [dest, fixtures, bin, join(root, "build")]) mkdirSync(dir);
    appWith(join(root, "build"), "new");
    const zip = `SPI-Code-${version}-arm64.zip`;
    execFileSync("ditto", ["-c", "-k", "--keepParent", "SPI Code.app", join(fixtures, zip)], {
      cwd: join(root, "build"),
    });
    writeFileSync(join(fixtures, "latest-mac.yml"), `version: ${version}\npath: ${zip}\n`);
    writeFileSync(join(fixtures, "SHA256SUMS"), `${sha256(join(fixtures, zip))}  ${zip}\n`);
    appWith(dest, "old");

    writeStub(
      bin,
      "curl",
      'out=""; url=""\nwhile (($#)); do case $1 in -o) out=$2; shift 2;; -*) shift;; *) url=$1; shift;; esac; done\ncp "$FIXTURES/$(basename "$url")" "$out" 2>/dev/null || exit 22',
    );
    writeStub(
      bin,
      "codesign",
      '[[ $1 == -dv ]] && printf "Identifier=com.danielscholl.spicode\\nTeamIdentifier=%s\\n" "$STUB_TEAM" >&2\nexit 0',
    );
    writeStub(bin, "spctl", "exit 0");
    writeStub(
      bin,
      "pgrep",
      'n=$(( $(cat "$COUNTS/pgrep" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$COUNTS/pgrep"\n[[ -n $STUB_RUNNING_AFTER && $n -ge $STUB_RUNNING_AFTER ]]',
    );
    writeStub(bin, "chmod", '[[ -n $STUB_CHMOD_FAIL ]] && exit 1\nexec /bin/chmod "$@"');
    writeStub(
      bin,
      "mv",
      'for last; do :; done\n[[ -n $STUB_MV_FAIL_INTO && $last == "$STUB_MV_FAIL_INTO" && $1 != */previous.app ]] && exit 1\nif [[ -n $STUB_KILL_AFTER_ASIDE && $last == */previous.app ]]; then /bin/mv "$@"; kill -"$STUB_KILL_AFTER_ASIDE" "$PPID" $$; fi\nexec /bin/mv "$@"',
    );
  });

  it("replaces the installed copy and leaves no staging behind", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Installed SPI Code ${version} in ${dest}`);
    expect(installed()).toBe("new");
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(dest, ".spi-code.lock"))).toBe(false);
  });

  it("replaces a copy with a folder it cannot delete", () => {
    mkdirSync(join(dest, "SPI Code.app", "Contents", "locked"));
    writeFileSync(join(dest, "SPI Code.app", "Contents", "locked", "file"), "x");
    chmodSync(join(dest, "SPI Code.app", "Contents", "locked"), 0o555);
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(installed()).toBe("new");
  });

  it("reports a previous copy it cannot delete and still releases the lock", () => {
    mkdirSync(join(dest, "SPI Code.app", "Contents", "locked"));
    writeFileSync(join(dest, "SPI Code.app", "Contents", "locked", "file"), "x");
    chmodSync(join(dest, "SPI Code.app", "Contents", "locked"), 0o555);
    const result = run({ STUB_CHMOD_FAIL: "1" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("SPI Code install: could not delete");
    expect(installed()).toBe("new");
    expect(existsSync(join(dest, ".spi-code.lock"))).toBe(false);
  });

  it("stops on a checksum mismatch before touching the installed copy", () => {
    writeFileSync(
      join(fixtures, "SHA256SUMS"),
      `${"0".repeat(64)}  SPI-Code-${version}-arm64.zip\n`,
    );
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match SHA256SUMS. Nothing was installed.");
    expect(installed()).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it("stops on another developer's signature", () => {
    const result = run({ STUB_TEAM: "AAAAAAAAAA" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not signed by SPI Code's developer");
    expect(installed()).toBe("old");
  });

  it("stops when SPI Code opens during the download", () => {
    const result = run({ STUB_RUNNING_AFTER: "2" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SPI Code is running. Quit it, then run this again.");
    expect(installed()).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it("puts the installed copy back when the new one cannot move in", () => {
    const result = run({ STUB_MV_FAIL_INTO: join(dest, "SPI Code.app") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The installed copy was kept.");
    expect(installed()).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it.each(["INT", "TERM"])(
    "puts the installed copy back when stopped by SIG%s mid-swap",
    (signal) => {
      const result = run({ STUB_KILL_AFTER_ASIDE: signal });
      expect(result.status).not.toBe(0);
      expect(installed()).toBe("old");
      expect(leftovers()).toEqual([]);
      expect(existsSync(join(dest, ".spi-code.lock"))).toBe(false);
    },
  );

  it("stops while another install holds the lock", () => {
    execFileSync("shlock", ["-f", join(dest, ".spi-code.lock"), "-p", String(process.pid)]);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("another SPI Code install is running");
    expect(installed()).toBe("old");
    expect(leftovers()).toEqual([]);
  });
});

describe.runIf(hasPwsh)("install.ps1", () => {
  const guidKey =
    "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ebf79690-99e3-5f65-8407-c6fb7ec3a36c";
  const prelude = `
$env:OS = 'Windows_NT'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$global:processChecks = 0
function Get-Process {
  param($Name, $ErrorAction)
  $global:processChecks++
  if ($env:STUB_RUNNING_AFTER -and $global:processChecks -ge [int]$env:STUB_RUNNING_AFTER) { [pscustomobject]@{ Name = $Name } }
}
function Invoke-WebRequest {
  param([switch] $UseBasicParsing, $Uri, $OutFile)
  Copy-Item -LiteralPath (Join-Path $env:FIXTURES ($Uri -split '/')[-1]) -Destination $OutFile
}
function Get-AuthenticodeSignature {
  param($LiteralPath)
  $certificate = [pscustomobject]@{}
  $certificate | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value { param($type, $issuer) $env:STUB_SIGNER }
  [pscustomobject]@{ Status = 'Valid'; SignerCertificate = $certificate }
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch] $Wait, [switch] $PassThru)
  Add-Content -LiteralPath $env:LOG -Value "$FilePath $ArgumentList"
  [pscustomobject]@{ ExitCode = 0 }
}
function Get-ItemProperty {
  param($Path, $LiteralPath, $ErrorAction)
  if ($LiteralPath -eq '${guidKey}') {
    [pscustomobject]@{ DisplayName = 'SPI Code ${version}'; DisplayVersion = '${version}'; UninstallString = '"' + (Join-Path $env:APPDIR 'Uninstall SPI Code.exe') + '" /currentuser' }
  } else {
    [pscustomobject]@{ DisplayName = 'SPI Code Preview'; DisplayVersion = '${version}'; UninstallString = '"' + (Join-Path $env:OTHERDIR 'Uninstall.exe') + '" /currentuser' }
  }
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls13
try { Get-Content -Raw -LiteralPath $env:SCRIPT | Invoke-Expression }
finally { Write-Output "protocols: $([Net.ServicePointManager]::SecurityProtocol)" }
`;

  let fixtures = "";
  let appDir = "";
  let log = "";

  function run(env: Record<string, string> = {}) {
    return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", prelude], {
      encoding: "utf8",
      env: {
        ...process.env,
        SCRIPT: powershellScript,
        FIXTURES: fixtures,
        APPDIR: appDir,
        OTHERDIR: join(root, "other"),
        LOG: log,
        STUB_SIGNER: "Daniel Scholl",
        SPI_CODE_NO_OPEN: "1",
        ...env,
      },
    });
  }

  const started = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/) : []);

  beforeEach(() => {
    fixtures = join(root, "release");
    appDir = join(root, "app");
    log = join(root, "started.log");
    mkdirSync(fixtures);
    mkdirSync(appDir);
    writeFileSync(join(appDir, "SPI Code.exe"), "");
    const exe = `SPI-Code-${version}-x64.exe`;
    writeFileSync(join(fixtures, exe), "installer");
    writeFileSync(join(fixtures, "latest.yml"), `version: ${version}\npath: ${exe}\n`);
    writeFileSync(join(fixtures, "SHA256SUMS"), `${sha256(join(fixtures, exe))}  ${exe}\n`);
  });

  it("installs silently, finds SPI Code by its own uninstall key and restores the session's protocols", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Installed SPI Code ${version} in ${appDir}`);
    expect(result.stdout).toContain("protocols: Tls13");
    expect(started()).toHaveLength(1);
    expect(started()[0]).toMatch(/SPI-Code-1\.2\.3-x64\.exe \/S$/);
  });

  it("opens the app unless told not to", () => {
    const result = run({ SPI_CODE_NO_OPEN: "" });
    expect(result.status).toBe(0);
    expect(started().at(-1)).toBe(join(appDir, "SPI Code.exe"));
  });

  it("stops on a checksum mismatch before starting the installer", () => {
    writeFileSync(join(fixtures, "SHA256SUMS"), `${"0".repeat(64)}  SPI-Code-${version}-x64.exe\n`);
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match SHA256SUMS. Nothing was installed.");
    expect(result.stdout).toContain("protocols: Tls13");
    expect(started()).toEqual([]);
  });

  it("stops on another publisher's signature", () => {
    const result = run({ STUB_SIGNER: "Someone Else" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is signed by 'Someone Else', not Daniel Scholl");
    expect(started()).toEqual([]);
  });

  it("stops when SPI Code opens during the download", () => {
    const result = run({ STUB_RUNNING_AFTER: "2" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SPI Code is running. Quit it, then run this again.");
    expect(started()).toEqual([]);
  });
});
