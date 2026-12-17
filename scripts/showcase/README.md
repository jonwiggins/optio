# Optio example workspace and product captures

The product tour uses real Optio web, SwiftUI, and Jetpack Compose screens with
fictional demonstration data. Session activity, historical results, and usage
figures are illustrative, not claims about actual agent runs. Apple glance images
come from the production SwiftUI components rendered by `WidgetSnapshots`; the
Dynamic Island layout is a component preview, not a photograph of a device.

## Add examples to a local deployment

From the repository root, with the normal Docker Desktop deployment running:

```bash
node scripts/showcase/seed.mjs --local
```

This explicitly targets Kubernetes context `docker-desktop`, namespace `optio`,
and the bundled `optio-postgres` deployment. It requires the local API on port
30400 with authentication disabled. It is not a production seeder.

It adds:

- 12 saved definitions covering a range of trigger types and all seven agent runtimes,
  plus a shell command and a local automation;
- three paused persistent-agent specialists;
- six completed, clearly labeled sample runs;
- three recorded sessions with example conversations and terminal output;
- an offline example machine with a fictional `/workspace/storefront` directory.

All local names begin with **Example ·**. Search for **Example** in Work and use
Recurring, Agents, or History to explore. All triggers and definitions are disabled,
and agents are paused. Nothing is queued, no external message is sent, and no real
agent or shell runs. The script creates no local credentials or integration accounts.

Rows use stable IDs and inserts run in one transaction. Re-running skips existing
rows, preserving edits and avoiding duplicates. The script does not reset examples
that you later enable. To make one real, review its prompt, replace placeholder
filters and destinations, select the correct credentials, and enable it deliberately.
Delete unwanted examples through the app. Your existing work is not changed.

## Capture the product tour

Use a separate private dev lab to keep personal work out of public screenshots.
The API is real; its container runtime and the playback daemon are simulated.

```bash
PUBLIC_URL=http://localhost:30311 bash apps/android/scripts/test-api.sh start --port 4965 --no-seed
node scripts/showcase/seed.mjs --lab 4965
node scripts/showcase/playback.mjs 4965
```

`PUBLIC_URL` allows the private web origin to open the terminal WebSocket.
The lab seeds dummy setup keys, connections, skills and a paused pull request
in its own database. Definitions show as armed for the tour, but all trigger rows remain disabled. The playback process
speaks the real Local WebSocket protocol and holds three simulated sessions open;
it executes no commands. Keep it running during capture, then stop it with Ctrl-C.

Run a built web image against this lab on a separate port (substitute an image built
from the current checkout):

```bash
docker run --rm --name optio-showcase-web \
  -p 127.0.0.1:30311:3000 \
  -e HOSTNAME=0.0.0.0 -e OPTIO_AUTH_DISABLED=true \
  -e INTERNAL_API_URL=http://host.docker.internal:4965 \
  -e PUBLIC_API_URL=http://localhost:4965 \
  optio-web:latest
```

In another terminal:

```bash
pnpm --filter @optio/shared build
node scripts/showcase/capture-web.mjs
node scripts/showcase/capture-work-form.mjs
```

The Work board and Pull requests use browser fixtures for provider usage,
additional running and queued tasks, tickets, pull requests and individual CI
jobs. These examples never enqueue work. The capture uses the shared PR
status logic, and the split view waits for the terminal playback.
The creation-form capture expands Environment and frames the trigger choices. Its connection credentials are dummy values; the form is never submitted.

Build and install the native **Debug** apps using the [iOS](../../apps/ios/README.md)
and [Android lab](../../apps/android/e2e/README.md) instructions. Use a disposable
iPhone simulator and Android emulator. The Compact capture uses an iPhone 18 Pro
Max in dark mode with the simulator clock set to 9:41.

```bash
export OPTIO_SHOWCASE_SIMULATOR="<simulator-uuid>"
xcrun simctl ui "$OPTIO_SHOWCASE_SIMULATOR" appearance dark
xcrun simctl status_bar "$OPTIO_SHOWCASE_SIMULATOR" override --time 09:41 \
  --batteryState charged --batteryLevel 100 --cellularMode active --cellularBars 4 --wifiBars 3
OPTIO_SHOWCASE_EMULATOR=emulator-5562 \
node scripts/showcase/capture-mobile.mjs
```

The script uses debug launch options to connect both apps to port 4965 and capture
Work, Recurring, a conversation, and New work, plus the iOS Overview. It never installs onto or changes a
physical phone. The Android emulator uses a fixed demo clock and suppresses
heads-up alerts while capturing. The Android capture uses an adb tunnel to the private API and waits for each screen’s example content before capturing. Raw PNGs go to `/tmp/optio-showcase-shots`.

The iPhone New work screen uses Compact with a scheduled morning release brief.
The Apple component sheet shows that brief in the Start widget and the same
storefront project in Work, the Live Activity and the Apple Watch Smart Stack.
To refresh the gallery and the iOS widget reference sheets, run the
[`WidgetSnapshots` tests](../../apps/ios/README.md#widgets-live-activities-and-apple-watch).
From the repository root, set `WIDGET_SHOTS` to the `optio-widget-shots` directory
printed by the test log and copy the dark mode screenshots.

```bash
cp "$WIDGET_SHOTS/product-glances-dark.png" /tmp/optio-showcase-shots/ios-glances.png
for size in small medium large; do
  cp "$WIDGET_SHOTS/sessions-$size-dark.png" "apps/ios/Design/widgets/$size-dark.png"
done
cp "$WIDGET_SHOTS/sessions-accessories-dark.png" apps/ios/Design/widgets/rectangular.png
```

Optimize the captures and rebuild the social card.

```bash
# Install cwebp with your package manager if needed.
node scripts/showcase/optimize.mjs
node scripts/showcase/capture-social.mjs
```

Web captures use a 1440-pixel viewport (1560 for split sessions) at 2× device scale for sharp text.
The optimizer preserves the PNG dimensions, records each image’s capture date,
and retains manifest entries for assets not recaptured in this run. The site’s
shared `Screenshot` component reads these dimensions and scales images uniformly;
do not hardcode a phone or browser aspect ratio.

The canonical WebP assets and a provenance manifest live in
[`apps/site/public/screenshots/showcase`](../../apps/site/public/screenshots/showcase/).
The README references that same directory. Inspect every capture before publishing;
verify that loading, setup, or permission screens were not captured by mistake.
The social-card script composes `apps/site/public/og-image.png` from the Overview
capture and the Optio wordmark.

When finished, stop the playback process, the showcase web container, and only the
lab/emulator you started:

```bash
docker stop optio-showcase-web
bash apps/android/scripts/emu.sh stop emulator-5562
bash apps/android/scripts/test-api.sh stop --port 4965
```

Do not restart or stop the user's normal Optio Local daemon. The paused examples in
the normal local deployment remain available independently of this lab.
