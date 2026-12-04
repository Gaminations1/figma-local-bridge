# Figma Local Bridge — read designs without MCP / REST limits

The Figma MCP and REST API are rate-limited because every call hits Figma's servers.
This plugin doesn't. Figma Desktop already has the open file in memory; the plugin walks
that in-memory node tree and exports images with Figma's local renderer, then sends the
result to your machine over a localhost WebSocket. No token, no quota, nothing leaves your machine.

    Figma Desktop (plugin)  <-ws:3056->  server.ts (relay)  <-ws->  cli.ts (you / your AI agent)

## Setup (once)
1. Install bun: https://bun.sh
2. Start the relay (keep it running):
       bun run bridge/server.ts
3. Figma **Desktop app** (not browser) -> Plugins -> Development -> Import plugin from manifest...
   -> pick `bridge/plugin/manifest.json`
4. Open the design file -> run plugin **Figma Local Bridge** -> panel says connected to :3056.
   Keep the panel open; closing it disconnects. If the file is view-only, duplicate it to your drafts.

## Use (run from this folder)
    bun bridge/cli.ts info                                # file name, pages
    bun bridge/cli.ts sel --depth 3                       # dump whatever you selected in Figma
    bun bridge/cli.ts find --name Header --type FRAME     # search by name (--all-pages for whole file)
    bun bridge/cli.ts find --text "Sign in"               # search by text content
    bun bridge/cli.ts dump --node 104:5121 --out home     # full node tree -> out/figma/home.json
    bun bridge/cli.ts export --node 104:5528 --out out/raw/card.png --scale 2
    bun bridge/cli.ts batch --manifest out/raw/list.json  # many exports in one round trip

## Plugin panel
Click **Hide** on the panel to hide it; the bridge stays connected. Run the plugin again to show it.
    bun bridge/cli.ts panel hide | show | stop

## Edit (preview unless --apply; one request = one undo step)
    bun bridge/cli.ts set    --node 12:34 --props '{"opacity":0.5,"fills":"#FF8800"}' --apply
    bun bridge/cli.ts text   --node 12:35 --text "Play now" --apply
    bun bridge/cli.ts delete --node 12:36 --apply
    bun bridge/cli.ts edit   --file ops.json --apply      # create, duplicate, move, group, instance...
See bridge/README.md "Editing" for every operation and property.

Node id: right-click layer -> Copy link; `node-id=104-5121` in the URL means `104:5121`.
The dump JSON has x/y/w/h, fonts, fills, strokes, effects, auto-layout and render bounds.
You can point an AI agent at these commands instead of Figma MCP.
