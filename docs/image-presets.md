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
`DOTNET_CLI_TELEMETRY_OPTOUT=1`, `DOTNET_NOLOGO=1` and
`DOTNET_SKIP_WORKLOAD_INTEGRITY_CHECK=1` (it installs no workloads), and puts
`~/.dotnet/tools` (global tools) on the `PATH`.

A repo is detected as `dotnet` when its root has a `global.json`, `*.sln`,
`*.slnx`, `*.csproj` or `*.fsproj`; its test command is then `dotnet test`. A
`package.json` beside them keeps the `dotnet` preset, since the base image
already has Node.js and the `full` preset has no .NET; any other language beside
them picks `full`, as for every multi-language repo.

To move to a new SDK release, change `DOTNET_SDK_10_VERSION` /
`DOTNET_SDK_11_VERSION` and both architectures' SHA-512s: the `hash` of the
`linux-x64` and `linux-arm64` `.tar.gz` in the first release's `sdk.files` of
`https://builds.dotnet.microsoft.com/dotnet/release-metadata/<channel>/releases.json`.
