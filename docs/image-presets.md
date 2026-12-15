# Image presets

The `node` and `full` agent presets install `unzip` before running the Bun
installer. This is a build prerequisite and requires no runtime configuration.
Choose either preset when building agent images with `images/build.sh`.

## dotnet

The `dotnet` preset (`images/dotnet.Dockerfile`, published as
`optio-agent-dotnet`) is the base image plus the .NET 10 SDK (LTS) and the
.NET 11 SDK side by side in `/usr/share/dotnet`: the latest SDK of each
channel (10.0.405 and 11.0.101). Without a `global.json`, `dotnet` uses the
newest; a `global.json` that pins an older feature band (`10.0.100`) needs
`"rollForward": "latestFeature"` to accept 10.0.405, as on any machine with
only the latest SDK. Both come from Microsoft's release archives, checked
against the SHA-512s Microsoft publishes for each architecture. The image sets
`DOTNET_CLI_TELEMETRY_OPTOUT=1`, `DOTNET_NOLOGO=1`,
`DOTNET_SKIP_WORKLOAD_INTEGRITY_CHECK=1` and
`DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE=1` (it installs no workloads),
`DOTNET_GENERATE_ASPNET_CERTIFICATE=false` (no dev certificate on first run),
`NUGET_XMLDOC_MODE=skip` (a smaller package cache) and
`MSBUILDTERMINALLOGGER=off` (plain build output, without the live-updating
terminal logger), and puts `~/.dotnet/tools` (global tools) on the `PATH`. It
also has ICU (`libicu74`, so cultures such as `nb-NO` work), `tzdata` (so
`TimeZoneInfo` finds IANA zones such as `Europe/Oslo`) and `libgssapi-krb5-2`
(Kerberos / Negotiate, e.g. `Microsoft.Data.SqlClient`).

Another SDK can be added from a repo's setup commands, without root:
`/usr/share/dotnet` belongs to the agent user, and Microsoft's
`dotnet-install.sh` is on the `PATH` as `dotnet-install` with
`DOTNET_INSTALL_DIR=/usr/share/dotnet`, so it installs next to the bundled
SDKs and `dotnet` finds it. For example `dotnet-install --jsonfile global.json`
(the SDK a repo's `global.json` names) or `dotnet-install --channel 9.0`. The
directory is part of the image, not of the pod's volumes, so the setup commands
install it again when the pod restarts. The script is pinned to a commit of
`dotnet/install-scripts` and checked against its SHA-256.

A repo is detected as `dotnet` when its root has a `global.json`, `*.sln`,
`*.slnx`, `*.csproj` or `*.fsproj`; its test command is then `dotnet test`. A
`package.json` beside them keeps the `dotnet` preset, since the base image
already has Node.js and the `full` preset has no .NET; any other language beside
them picks `full`, as for every multi-language repo.

To move to a new SDK release, change `DOTNET_SDK_10_VERSION` /
`DOTNET_SDK_11_VERSION` and both architectures' SHA-512s: the `hash` of the
`linux-x64` and `linux-arm64` `.tar.gz` in the first release's `sdk.files` of
`https://builds.dotnet.microsoft.com/dotnet/release-metadata/<channel>/releases.json`. To update
`dotnet-install`, set `DOTNET_INSTALL_COMMIT` to a newer commit of
`dotnet/install-scripts` and `DOTNET_INSTALL_SHA256` to the SHA-256 of its
`src/dotnet-install.sh`.
