# Figma Local Bridge

Read, export, check and edit the file open in **Figma Desktop** from your terminal or your AI agent:
no Figma API token, no rate limits, no MCP quota. Nothing leaves your machine.

```
Figma Desktop (plugin)  <── ws://localhost:3056 ──>  server.ts (relay)  <──>  cli.ts (you / your AI agent)
```

## Why

The Figma REST API and the Figma MCP server send every call to Figma's servers, so they are metered.
Image exports in particular run out fast, and once the quota is gone the wait can be days.

Figma Desktop already holds the open file in memory. This bridge is a small development plugin that
reads that in-memory document and renders images with Figma's own local renderer, then passes the
result to a relay on `localhost`. A command-line tool talks to the relay. Because nothing goes
through Figma's servers, there is no quota: the only limit is your machine.

It was built for design-to-code work (Unity, web, apps) with AI coding agents such as Claude Code and
Cursor, but every command works just as well by hand.

## What it does

**Read**
- `info`, `dump`, `find`, `sel`: file and page info, full node trees as JSON (position, size, fonts,
  fills, strokes, effects, auto layout, exact render bounds), search by name, type or text, and
  "whatever I have selected in Figma right now".
- Always reads the live document, so a dump never goes stale.

**Export**
- PNG, JPG or SVG at any scale, one node or a whole batch in one round trip.
- Hidden layers are made visible for the export and restored afterwards.
- `--opaque`: export layers that rest at opacity 0 (common in motion designs) at full opacity.
- `--unclipped`: export a layer whole, even where its parent frame clips it.
- `--time 1.5`: export a frame as it looks at that moment of its keyframe animation.
- `--base`: export the design values, ignoring keyframe tracks.

**Motion**
- `tracks`: read the keyframe tracks of a frame and its layers (time, value and easing per key).
- Write keyframes, remove tracks, retime and set timeline length through `edit`.

**Check text before you build it**
- `audit`: finds text that will not fit its box: too tall for a fixed-size box, a word wider than
  its box, truncation and line limits, text cut by a clipping frame, missing fonts.
- `--grow 1.3` checks the same layout as if every text were 30% longer, to catch problems with
  translations early.

**Edit**
- Set properties, change text, create, duplicate, move, group and delete layers, and place component
  instances.
- Every edit is a **preview** until you add `--apply`. The whole request is checked first; if any
  part is wrong, nothing changes. An applied request is one undo step (Cmd+Z in Figma).

## Requirements

- **Figma Desktop** (development plugins do not run in the browser).
- **[Bun](https://bun.sh)** to run the relay and the command-line tool. No other dependencies.
- Edit access to the file for exports that make temporary copies, for `audit`, and for editing.
  Dev Mode and view-only files can be read but not changed; duplicate a view-only file into your
  drafts to work on it.

Developed and tested on macOS.

## Quick start

1. Install Bun if `bun --version` fails:

   ```bash
   curl -fsSL https://bun.sh/install | bash
   ```

2. Clone the repository and start the relay. Leave it running:

   ```bash
   git clone https://github.com/Gaminations1/figma-local-bridge.git
   cd figma-local-bridge/figma-bridge
   bun run bridge/server.ts
   ```

   On first start it creates a secret token in `figma-bridge/.bridge-token`. The command-line tool
   reads it automatically.

3. In Figma Desktop: **Plugins → Development → Import plugin from manifest…** and choose
   `figma-bridge/bridge/plugin/manifest.json`. You only do this once.

4. Open your design file and run **Plugins → Development → Figma Local Bridge**. The panel shows
   **Connected to bridge :3056**. Keep the plugin running; **Hide** hides the panel without
   disconnecting.

5. Check the connection (all commands run from the `figma-bridge` folder):

   ```bash
   bun bridge/cli.ts info
   ```

## Examples

Node ids come from a layer's link (right-click → **Copy link**): `node-id=104-5121` means `104:5121`.

```bash
bun bridge/cli.ts sel --depth 3                                   # the layer selected in Figma
bun bridge/cli.ts find --text "Sign in" --all-pages               # search text in the whole file
bun bridge/cli.ts dump --node 104:5121 --out home                 # node tree -> out/figma/home.json
bun bridge/cli.ts export --node 104:5528 --out out/raw/card.png --scale 2
bun bridge/cli.ts export --node 104:5600 --out out/raw/glow.png --opaque --unclipped
bun bridge/cli.ts export --node 104:5700 --out out/raw/intro.png --time 0,0.5,1   # intro_t0.png, ...
bun bridge/cli.ts tracks --node 104:5700                          # keyframes of an animated frame
bun bridge/cli.ts audit  --node 104:5121 --grow 1.3               # text that won't fit, even 30% longer
bun bridge/cli.ts text   --node 104:5135 --text "Play now"         # preview
bun bridge/cli.ts text   --node 104:5135 --text "Play now" --apply # apply (one undo step)
```

Run `bun bridge/cli.ts` with no command to list every command and flag.

## Using it with an AI agent

Point your agent at [INSTALL.md](INSTALL.md). It is written as instructions for an agent: how to
check the setup, what to do with a pasted Figma link, how to preview and apply edits, and what each
error means. After that, the agent can read and export designs with the commands above instead of
calling the Figma MCP server or the REST API.

## Documentation

- [figma-bridge/bridge/README.md](figma-bridge/bridge/README.md): full reference for every command,
  flag, edit operation, motion operation and the audit codes.
- [INSTALL.md](INSTALL.md): setup and troubleshooting, written for AI agents.

## Security

- The relay listens on `localhost` only, so other devices on your network cannot connect.
- Every client must send a secret token. The relay creates it on first start in `.bridge-token`
  (readable only by you) and the command-line tool reads it from there, so there is nothing to set
  up. Web pages open in your browser cannot read or edit your file. Delete the file and restart the
  relay to make a new token.
- Optional: set the `FIGMA_BRIDGE_TOKEN` environment variable to choose your own token. When it is
  set, the relay and the command-line tool use it instead of `.bridge-token`.
- Plugin connections from web-page origins are refused.
- The plugin's network access is limited to `ws://localhost:3056` in its manifest.
- `.bridge-token` and the `out/` folder are in `.gitignore`. Do not commit them.

## Limitations

- Figma Desktop must be open with the plugin running on the file you want. The plugin only sees the
  file it runs in.
- Text in a font that is not installed on your machine cannot be measured or edited.
- Figma does not record keyframe changes in its undo history, so Cmd+Z does not revert them.
- `--time` bakes opacity, scale, rotation and position; other animated properties are listed as not
  baked.

## Credits

The text overflow audit is adapted from the idea of `auditTextOverflow` in
[david-buck/figma-local-bridge](https://github.com/david-buck/figma-local-bridge) (MIT), a separate
project with a similar name.

## License

[MIT](LICENSE)
