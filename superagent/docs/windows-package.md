# Windows package maintenance

For installation and first-run setup, use the shared [installation guide](../install.md). This page covers Windows build artifacts, offline installation and validation.

The **Windows x64 package** job in **OpenViking SuperAgent Release** builds the Windows ZIP.
It shares the POSIX workflow's pull-request, manual and `openviking-superagent@*` tag
triggers. A release tag names the version, so the Windows package of `0.6.0` is
`0.6.0`, as its macOS/Linux archives are; any other run is
`<package version>-<commit>`.
Manual and tag runs also publish it to the release bucket under
`superagent/windows/` (see [Download and install](#download-and-install));
PR runs only keep the GitHub Actions artifact (sign-in required, expires after
14 days). It has its own feed: `superagent/latest` is only for macOS/Linux
releases, so a Windows `ovsa upgrade` follows the Windows channel (see
[Upgrade and rollback](installation-reference.md#upgrade-and-rollback))
instead of the stable `latest` pointer.
The package's `release.json` identifies the exact built commit (a PR run normally
builds GitHub's merge commit), Node version and ZIP SHA-256.
For a manual Windows-only test run, select the branch under **OpenViking SuperAgent Release → Run
workflow** and enable `windows_only`. This skips the POSIX build and POSIX TOS
publisher; the Windows package is still published to TOS. Leaving that option off preserves the existing manual POSIX publishing
behavior as well as building the Windows artifact.

The ZIP includes committed OpenViking SuperAgent source, Windows Node/npm, production dependencies,
PM2 and the pinned Windows lark-cli. It needs no system Node/npm/PM2 installation.
It does not install OpenViking, model runtimes or credentials. Pi requires Git
Bash. Slack still needs an explicit, separately
validated CLI. The package does not restore fixes removed from the slim Windows
branch; pinned lark-cli/preflight compatibility still needs real-account testing.

Earlier releases served this tree under `superagent/windows-preview/`, and their
packages named the metadata `windows-preview.json`. Nothing is published there
any more: a machine installed from that channel updates by running the install
line once (see [Coming from the preview channel](#coming-from-the-preview-channel)),
and `ovsa upgrade` continues on the channel above afterwards.

## Download and install

The newest Windows package is always at
`https://ovrelease.tos-cn-beijing.volces.com/superagent/windows/latest/`
(the build's version is in `latest/version`; every build also stays at
`superagent/windows/<version>/`). No GitHub account is needed. Tag
releases are also attached to the `openviking-superagent-windows@<version>`
GitHub release, and the `openviking-superagent-latest` release carries the
newest version in `windows-version`; manual runs are on TOS only.

Use a normal, non-administrator Windows 10/11 x64 account. Paste this into
PowerShell 7 or Windows PowerShell 5.1:

```powershell
irm https://openviking.ai/superagent/install.ps1 | iex
# or, the installer straight from the TOS bucket:
irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1 | iex
```

The installer asks TOS and GitHub Releases for the latest version at once and
resolves it from whichever answers first. It then downloads the first 8 MB of
that version's ZIP from both for up to 5 seconds, and fetches the ZIP and its
required SHA-256 from the faster source (falling back to the other source for the
same version when the download or the check fails), verifies it, and uses the same install,
self-check, PATH and first-run setup steps as the local installer. Download or
verification failure leaves the installed release unchanged. Temporary downloads
are removed on success and failure. The current terminal can run `ovsa` afterwards.

To pin a version or pass options without `iex`:

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version '<version>' -NoSetup -Lang en
```

`OV_SUPERAGENT_VERSION` and `OV_SUPERAGENT_DOWNLOAD_BASE` environment variables are also accepted
by the one-line command. The download base is the OpenViking SuperAgent root (before
`/windows`), must use HTTPS, and defaults to the release bucket above;
setting it (or `-DownloadBase`) makes it the only source unless
`OV_SUPERAGENT_GITHUB_BASE` is set as well.
The existing `install-windows.ps1 -File <zip>` offline entry remains available.

## Coming from the preview channel

Windows packages published before this channel were built as
`<package version>-windows-preview-<commit>`, were served under
`superagent/windows-preview/`, and named their metadata `windows-preview.json`
with a `channel` of `windows-preview`. None of that is published any more, and
an installation from then does not have to be removed first: run the install
line once. It installs this channel's release into the same
`~\.ov-superagent` home and leaves the manifest, the instances' data and the
PATH entry as they are. Then, while no other install holds the deploy lock:

- the metadata of every release kept under `~\.ov-superagent\releases` is
  renamed from `windows-preview.json` to `release.json`, so `ovsa --version`,
  the console and a rollback to a kept release report the same release as
  before (it prints how many it renamed);
- staging directories an interrupted older install left under `releases\.pending-*`
  are removed (it prints how many);
- from then on `ovsa upgrade` follows the channel above.

`ovsa --version` on the old release may still say `…-windows-preview-…` for
releases kept from before; the version on disk does not change, only the name of
the file that describes it. Reinstalling one of those old versions puts that
release's own installer back in charge of `ovsa upgrade`, which asks the retired
path; run the install line once to return to this channel.

## Install a local artifact

Use a normal, non-administrator Windows 10/11 x64 account, in PowerShell 7 or
Windows PowerShell 5.1. Extract the downloaded Actions artifact to a directory
first: it contains the **inner** OpenViking SuperAgent ZIP, its `.sha256`, `release.json`,
`install-windows.ps1` and these instructions. Keep the ZIP and checksum together,
then from that directory:

```powershell
$archive = (Get-ChildItem -File -Filter 'superagent-*-win32-x64.zip').FullName
if (@($archive).Count -ne 1) { throw 'Expected exactly one OpenViking SuperAgent ZIP' }
./install-windows.ps1 -File $archive
```

This takes the steps, and prints the words, of the macOS/Linux installer: verify,
unpack, self-check, install, then say what is next. It verifies the SHA-256
(a package without a `.sha256` beside it installs with a note instead of a
check), unpacks into a staging directory while rejecting unsafe entries, runs the
package's own runtime check, and only then installs. The layout is the POSIX one
under `~\.ov-superagent`: `releases\<version>`, the `current` link, the `rollback` link
to the version installed before, `bin\ov-superagent.cmd`, and `~\.ov-superagent\bin` on the PATH of
the terminal that ran the installer and of new ones. The release also carries `bin\pm2.cmd`, so `ovsa start`
runs its PM2 with its own Node. Installing the same version again changes nothing;
installing another one moves `current` and keeps the previous release.

`-Lang en` picks the language for this run and saves it in `~\.ov-superagent\language`, as
`ovsa --lang` does; `OV_SUPERAGENT_LANG` overrides it for one run and `NO_COLOR` turns the
colours off. Colour and the unpacking spinner appear only on a terminal; piped
output stays plain lines.

OpenViking SuperAgent's home is `$env:HOME` when it is set, otherwise `%USERPROFILE%`: `ov-superagent`, the
installer and the release link all resolve it that way, so a machine that points
`HOME` elsewhere still gets one installation. `bin\ov-superagent.cmd` reads neither — it
finds the `.ov-superagent` directory it was written into — so `ovsa` keeps working if `HOME`
changes later; only a new install follows it.

With no manifest yet and a terminal to ask in, the installer goes straight into
`ovsa setup`, as the POSIX installer does. `~\.ov-superagent\bin` is on the PATH of the
terminal that ran it, so `ovsa setup` works in that same window; keep it open until
setup finishes. A `cmd.exe` window opened before the install does not see the new
PATH. `-NoSetup`, or a run with no terminal, stops after the install and prints
`next: run ovsa setup`.

The package does not carry OpenViking. When setup runs next it asks for the
connection itself, as install.sh leaves that to setup; otherwise the installer
runs the same `check-ov.mjs` probe, reports the result, and installs anyway,
because the manifest is then written by hand.

### An isolated copy

`-Destination` installs into exactly that new directory and changes nothing else:
no `current`, no launcher, no PATH entry, no saved language, no lock. Use it to
keep an existing installation and configuration untouched.

```powershell
$destination = Join-Path $env:LOCALAPPDATA 'SuperAgentPreview\test-1'
./install-windows.ps1 -File $archive -Destination $destination
```

An existing destination is rejected, including on repeated installation. In
neither mode does the installer write configuration, start services, or switch an
existing `~\.ov-superagent\current` installation. The checksum detects corruption; obtain
both the package and installer from a trusted run. If local execution policy
blocks downloaded scripts, review/unblock them under your organization's policy;
administrator rights and a machine-wide policy change are not required.

## Configure and test

A first install is configured by `ovsa setup`, which the installer starts in the
same terminal: it picks the runtime, records an existing OpenViking service and
connects a channel. Afterwards start the release with `ovsa`, which runs that
release and, through its own `bin\pm2.cmd`, that release's PM2 and Node; no global
Node or PM2 is used. The console port is 3737: stop any conflicting instance
first.

```powershell
ovsa start
ovsa status
ovsa logs primary
ovsa stop
```

An isolated copy is not under `~\.ov-superagent\current`, so `ovsa` cannot manage it: write
its manifest from `config.example.json` as [windows.md](windows.md) describes (only
the `primary` agent, absolute Windows paths, an existing OpenViking service), then
start it with the `superagent.ps1` inside the copy and an explicit `PM2_HOME`:

```powershell
$destination = Join-Path $env:LOCALAPPDATA 'SuperAgentPreview\test-1'   # as installed above
$home = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }   # OpenViking SuperAgent's home
$env:PM2_HOME = Join-Path $home '.ov-superagent\pm2'
$config = Join-Path $destination 'config.json'
& "$destination\superagent.ps1" -Action start -Config $config
& "$destination\superagent.ps1" -Action logs
& "$destination\superagent.ps1" -Action stop
```

Both paths use the package's Node and PM2 and manage only `superagent-primary`/`superagent-console`. `-Action start` and `-Action restart` first remove those apps (and an older `superagent-updater`/`superagent-web`/`vika-primary`/`vika-web`, if present) and then start them, so an old copy never runs beside the new one.
Windows PM2 is unmodified: a different `PM2_HOME` is **not** proof of process
isolation. Do not run alongside an existing instance with those names, reuse a
running PM2 daemon from another Node installation, or use `pm2 kill` on a shared
machine. Prefer a dedicated Windows test account/machine for first acceptance.

The GitHub-hosted runner does not certify non-administrator acceptance. Test the
installation above from a normal user account on the target machine.

CI checks installation with PowerShell 7 and 5.1 in both modes, the default layout
with `current`, `rollback` and the launcher, the PATH the installer leaves in the
running terminal, relocation into a Chinese/space path, bundled runtime loading
without global Node/PM2, and selected Windows regression tests. It does not
authenticate to a model or connector. On your machine, verify
actual PIDs, the configured `/ready` response and connector state, then one
uniquely labelled message/reply with no duplicate delivery. Report the commit,
Windows/PowerShell versions, results and sanitized errors. `ovsa upgrade <instance|all>`
installs the newest Windows package through the `install-windows.ps1` inside the installed
release, restarts the instances and rolls a release back if it cannot start; see
[Upgrade and rollback](installation-reference.md#upgrade-and-rollback). Only a
release that ships the console can run this: an older install updates by
running `install.ps1` once from a newer package, after which `upgrade` works. A default install keeps
the version it replaced under `~\.ov-superagent\releases` and names it in
`~\.ov-superagent\rollback`, so a manual rollback means installing that version again
(`install.ps1 -Version <version>`) and running `ovsa restart`; an isolated
copy is rolled back by stopping it and starting the preserved installation with its
own configuration. `ovsa autostart enable` writes a script into the current user's
own Startup folder — no service, no administrator, visible in Task Manager's
Startup tab — which runs `ovsa start` hidden at logon and logs to
`~\.ov-superagent\logs\autostart.log`; an isolated copy is not covered by it.
`ovsa start` and `ovsa upgrade` need `current` to be a directory
link: on a volume without junctions the installer writes a pointer file instead, which
runs `ov-superagent` but cannot be resolved as a release. Upgrade also needs the
package's `scripts\windows\install-windows.ps1` and Windows PowerShell (5.1 is enough);
it hands the publication to that script instead of downloading the ZIP itself.


### Installer recovery and HOME overrides

OpenViking SuperAgent explicitly prefers `HOME` over `USERPROFILE`. This differs from Node's
Windows `os.homedir()`. Installation, setup, release lookup and login startup
must use that same OpenViking SuperAgent home. The login entry stays in Windows' `APPDATA`
Startup folder and captures the chosen HOME and PATH for its child process.
`OV_SUPERAGENT_HOME` in the PowerShell fixture runner is an installer test override,
not a supported runtime configuration directory override.

Release versions must be safe single directory names. Existing release trees
are never overwritten: identical contents can be reused; different contents
or reparse points fail with the original tree preserved. Link replacement
prepares new links first and restores current/rollback on a caught failure.
The pair of renames is not crash-atomic. If recovery itself fails, the error
names the retained `.old-*` links; preserve them for recovery.

Run both `scripts/windows/test-install-windows.ps1` and
`scripts/windows/test-install-transactions.ps1` under PowerShell 7 and Windows
PowerShell 5.1. The latter injects preparation, current-switch, rollback-switch
and recovery failures without touching the real installation. Linux runs cover
file-pointer recovery only; Windows runs also exercise junctions. Real login
startup and authenticated model/IM operation still require a Windows machine.
