# bridge — direct Figma plugin channel (instead of REST / MCP)

Reading structure and exporting images both skip Figma's servers: **no token, no quota**.

```
Figma Desktop                       This machine                  Your tools
┌──────────────────┐   WS   ┌───────────────┐   WS   ┌──────────────────┐
│ plugin/code.js    │◄─────►│ server.ts      │◄─────►│ cli.ts            │
│  reads in-memory  │        │  :3056 relay   │        │  bun bridge/cli…  │
│ plugin/ui.html    │        │               │        │                  │
└──────────────────┘        └───────────────┘        └──────────────────┘
```

## Why it is not rate-limited

- **Structure** comes from `figma.root` / `getNodeByIdAsync` / `findAll`. Figma Desktop already
  has the scene graph in memory; this is just JS walking objects inside the app. No HTTP request,
  so the server never knows you read anything.
- **Images** come from `node.exportAsync()`. Figma's own renderer rasterises locally, and the
  bytes come back as base64 (`figma.base64Encode`) over the local WebSocket.

By contrast, REST `GET /v1/images/:key` asks Figma's servers to render for you, and once the quota
is used up `retry-after` can be ~4.5 days. MCP is similar: `get_design_context` / `download_assets`
are metered per plan, and the Starter allowance runs out quickly. This bridge uses neither; the only
limit is your machine.

## What you get beyond REST

| Capability | REST | This bridge |
|---|---|---|
| Image export quota | 429, retry-after ≈ 4.5 days | Unlimited |
| `absoluteRenderBounds` | Available, but exports are limited | Available and verifiable right away: exact text ink bounds |
| Hidden nodes | Only a `hidden` flag; export gives a blank 1x1 | Temporarily made visible for export, then restored |
| Opacity-0 / clipped layers | Blank, or cropped by the parent frame | `--opaque` and `--unclipped` render them whole |
| Layers with keyframe tracks | Rendered at the tracks' resting values | `--base` renders the design values |
| Hidden/visible naming | Easy to confuse (`visible` vs `hidden`) | Always serialised as `hidden`, same as REST |
| Freshness | A dump is a snapshot and goes stale | Reads the current document every time |
| Pointing at a layer | Not possible | `sel` reads whatever you selected in Figma |

## Install (once)

1. Start the relay (from the `figma-bridge` folder):

   ```bash
   bun run bridge/server.ts
   ```

2. Figma Desktop → **Plugins → Development → Import plugin from manifest…**
   → choose `bridge/plugin/manifest.json`
3. Open the design file → run **Figma Local Bridge** → the panel shows "Connected to bridge :3056".

Keep the plugin panel open to stay online. It reconnects automatically 2s after a drop.

> **`allowedDomains` must use `localhost`, not a bare IP.**
> `ws://127.0.0.1:3056` is rejected: `Manifest error: Invalid value for devAllowedDomains.
> 'ws://127.0.0.1:3056' must be a valid URL.` Keep `ws://localhost:3056`.
>
> If you change the port and still get a manifest error, a fallback is
> `{"allowedDomains":["*"],"reasoning":"Local WebSocket relay"}`.

## Usage

```bash
bun bridge/cli.ts info                                    # file name / pages / current page
bun bridge/cli.ts dump --node 104:5121 --out hall         # flat node tree → out/figma/hall.json
bun bridge/cli.ts dump --node 104:5411 --depth 6          # limit depth
bun bridge/cli.ts find --name Header --type FRAME         # search by name/type
bun bridge/cli.ts find --text "Sign in" --all-pages       # search text across the whole file
bun bridge/cli.ts sel --depth 3                           # read the layer selected in Figma
bun bridge/cli.ts export --node 104:5528 --out out/raw/card.png --scale 2
bun bridge/cli.ts export --node 7088:34486 --out out/raw/anim.png --time 1.5      # one moment of the animation
bun bridge/cli.ts export --node 7088:34486 --out out/raw/anim.png --time 0,2,4,6  # anim_t0.png, anim_t2.png, ...
bun bridge/cli.ts export --node 7123:24152 --out out/raw/ring.png --opaque          # a layer resting at opacity 0
bun bridge/cli.ts export --node 7123:24949 --out out/raw/purse.png --unclipped     # not cropped by the parent frame
bun bridge/cli.ts export --node 7123:24948 --out out/raw/burst.png --base          # design size, ignoring keyframe tracks
bun bridge/cli.ts batch --manifest out/raw/cards.json     # export many in one round trip
```

A plain export renders the static design (keyframe tracks are ignored). `--time` renders the
animation at that moment instead: the plugin copies the node, bakes every animated layer's
OPACITY / SCALE / ROTATION / TRANSLATION value at that time into the copy, exports it and deletes it
(copy and delete are one undo step, so nothing is left behind). Scale and rotation are applied around
each layer's centre, and only the exported node's own animated descendants are baked (not animations
on its ancestors). Other animated properties are listed as "not baked".

`--opaque` exports at full opacity. Motion layers often rest at opacity 0 (they only fade in on the
timeline), and a layer under an opacity-0 parent exports as a blank 1x1 image. The node and every
ancestor below full opacity are set to 1 for the export and restored right after (variable bindings
included). With `--time`, the baked opacity is overridden too.

`--unclipped` exports a copy of the node moved to the page at the same absolute position and
rotation, so a parent frame's "clip content" no longer crops it (a layer hanging off the edge of its
screen frame, say). The copy is deleted again; copy and delete are one undo step. It combines with
`--time` and `--opaque`.

`--base` exports a copy with every keyframe track removed, so each layer renders its own design
values. A plain export applies each track's resting value: a layer whose scale track ends at 1.5
exports 1.5x too big, and one whose opacity track rests at 0 exports blank. Tracks are removed from the
node and its descendants (instance sublayers cannot carry tracks). It combines with `--opaque` and
`--unclipped`, but not with `--time`. The copy is deleted again (one undo step).

All three need a file you can edit (not Dev Mode).

`dump` output has the same fields as a REST dump: `id/name/type/x/y/w/h/depth/font/fills/
effects/layout/exportSettings/renderBounds`, in depth-first order. `x`/`y` are relative to the
parent (0 for the dump root); `absX`/`absY` are canvas coordinates, the same space `set` uses for a
top-level frame. A dump of a page (`--node 0:1 --depth 1`) lists where each top-level frame sits, and
`find` prints `@ absX,absY` for every match.

`batch` manifest format:

```json
[
  { "nodeId": "104:5528", "out": "out/raw/cover-a.png", "scale": 2 },
  { "nodeId": "104:5550", "out": "out/raw/cover-b.png", "scale": 2, "opaque": true, "unclipped": true }
]
```

`opaque` / `unclipped` / `base` per item override the batch's `--opaque` / `--unclipped` / `--base` flags.

## Text overflow audit

Checks every visible text layer under a node and prints the ones that will not fit:

```bash
bun bridge/cli.ts audit --node 7123:26830                 # problems only
bun bridge/cli.ts audit --node 7123:26830 --grow 1.3      # as if every text were 30% longer (translations)
bun bridge/cli.ts audit --node 7123:26830 --all --out audit_levelend   # every text, and save JSON
```

| Code | Means |
|---|---|
| `TOO_TALL` | Fixed-size box: the wrapped text needs more height than the box has |
| `WORD_TOO_WIDE` | One word is wider than the box, so it breaks mid-word |
| `GROWS_OUTSIDE` | Auto-width text (with `--grow`) gets wide enough to leave the audited node |
| `TRUNCATES` | Truncation is on; says whether the text is cut now |
| `MAX_LINES` | A line limit is set |
| `CLIPPED` | A frame with "clip content" cuts the text box |
| `OUTSIDE_FRAME` | The text box extends outside the audited node |
| `MISSING_FONT` | The font is not installed, so it was not measured |
| `NOT_MEASURED` | Dev Mode (read-only) or the font failed to load |

Text is measured on hidden temporary copies, which are deleted again (one undo step), so the file
does not change. `--grow` pads each text by repeating its own characters, so letter widths stay
realistic; text without letters (numbers, symbols) is left as is. Hidden layers and layers under opacity 0 are skipped unless `--include-hidden`. The exit
code is 2 when any text is cut, overflows or could not be measured, so scripts can fail on it.

The idea comes from the `auditTextOverflow` tool in
[david-buck/figma-local-bridge](https://github.com/david-buck/figma-local-bridge) (MIT).

## Plugin panel

The panel is a small bar showing the connection status. Click **Hide** to hide it: the bridge keeps
running and stays connected. Run the plugin again from the Plugins menu to show it.

```bash
bun bridge/cli.ts panel hide    # hide the panel (still connected)
bun bridge/cli.ts panel show    # show it again
bun bridge/cli.ts panel stop    # stop the plugin (disconnects)
```

## Editing

The bridge can also change the open file. Edits happen inside Figma Desktop exactly like your own
changes, so there is still no quota and no cost. You need edit access to the file (Dev Mode and
view-only files are read-only).

**Every edit is a preview unless you add `--apply`.** The plugin always validates the whole request
first; if anything is wrong, nothing changes. With `--apply`, everything in one request becomes a
single undo step, so **Cmd+Z** in Figma reverts it. **Keyframe changes are the exception:** Figma does
not record them in its undo history, so Cmd+Z does not revert them (the CLI says so when a request
changed keyframes).

If an op still fails half-way through an apply, the plugin puts back the keyframes it changed and
undoes its other changes; it never calls undo when only keyframes changed (that would revert the
*previous* request).

Groups: Figma can shift the other layers of a group while an edit changes the group's bounds. After
each op the plugin checks the layers of the outermost group around it and moves back any layer the
op did not mean to move (the result notes "kept N grouped layer(s) in place").
Layers inside the moved, rescaled or flipped layer count as meant: moving or rescaling a group keeps its
children with it.

```bash
bun bridge/cli.ts set    --node 12:34 --props '{"opacity":0.5,"fills":"#FF8800"}' --apply
bun bridge/cli.ts text   --node 12:35 --text "Play now" --apply
bun bridge/cli.ts delete --node 12:36 --apply
bun bridge/cli.ts edit   --file ops.json --apply          # many operations at once
bun bridge/cli.ts edit   --json '[{"op":"set","node":"12:34","props":{"visible":false}}]'
```

### Operations (`edit`)

| op | Fields | Does |
|---|---|---|
| `set` | `node`, `props` | Change properties |
| `create` | `type`, `parent?`, `index?`, `props?`, `as?` | New `FRAME` `RECTANGLE` `ELLIPSE` `TEXT` `LINE` `POLYGON` `STAR` `COMPONENT` |
| `instance` | `component` (id) or `componentKey` (library), `parent?`, `index?`, `props?`, `as?` | Place a component instance |
| `duplicate` | `node`, `child?`, `parent?`, `index?`, `props?`, `as?` | Copy a layer (without `parent`: into the source's own parent, just above it; `x`/`y` are in that parent's space) |
| `move` | `node`, `child?`, `parent`, `index?` | Move into another frame/group |
| `group` | `nodes`, `name?`, `as?` | Group layers |
| `delete` | `node` | Remove a layer |
| `rescale` | `node`, `child?`, `scale` | Scale a layer and everything in it (strokes, effects, text) |
| `flip` | `node`, `child?`, `axis` (`x` or `y`) | Mirror a layer around its own centre; it stays in place |
| `select` | `nodes` | Select and zoom to layers in Figma |
| `annotate` | `node`, `label` | Replace the layer's Dev Mode annotations with one markdown note (`label` empty clears them) |

`parent` defaults to the current page (for `duplicate`: the source's parent). `as: "card"` names a new layer so later operations in the
same request can use `"$card"` as a node or parent.

Example `ops.json`:

```json
[
  { "op": "create", "type": "FRAME", "as": "card",
    "props": { "name": "Card", "width": 240, "height": 120, "fills": "#1E1E2E", "cornerRadius": 16,
               "layoutMode": "VERTICAL", "padding": 16, "itemSpacing": 8 } },
  { "op": "create", "type": "TEXT", "parent": "$card",
    "props": { "characters": "Hello", "fontSize": 18, "fontStyle": "Bold", "fills": "#FFFFFF" } },
  { "op": "select", "nodes": ["$card"] }
]
```

### Motion (keyframe animation)

Read the tracks of a frame and everything animated inside it:

```bash
bun bridge/cli.ts tracks --node 7088:22788            # prints t=value per key, per property
bun bridge/cli.ts tracks --node 7088:22653 --shallow  # just that layer
```

Write them with `edit` (preview unless `--apply`, one undo step like every other edit):

| op | Fields | Does |
|---|---|---|
| `keyframes` | `node`, `child?`, `property`, `keys: [{ t, v, ease? }]`, `base?` | Replace one property's track |
| `untrack` | `node`, `child?`, `property?` (name or list; none = all) | Remove tracks |
| `retime` | `node`, `child?`, `by?` (s), `scale?`, `property?`, `max?` | Shift / stretch existing keys; keys past the timeline end are dropped |
| `timeline` | `node`, `duration` (s) | Set the length of the node's timeline (frame, or the component set for components) |

- `property`: `OPACITY`, `SCALE_XY`, `ROTATION`, `TRANSLATION_X`, `TRANSLATION_Y`, ... (as `tracks` lists them).
- `t` is seconds on the timeline. `v` is a number, or `{ "x": 1, "y": 1 }` for `*_XY` properties.
- `ease` is the curve from this key to the next: `LINEAR` (default), `EASE_IN`, `EASE_OUT`, `EASE_IN_AND_OUT`,
  `EASE_OUT_BACK`, or `[x1, y1, x2, y2]` for a custom cubic bezier.
- `base` is the value outside the keyed range; it defaults to the existing track's, or 1 for opacity/scale, else 0.
  Keep `base` at the rest value (1) for `SCALE_*` tracks: with another base, `export --time` renders every
  key multiplied by it (a 0.3 base turned a peak of 1 into 0.3).
- Components inside one component set share one timeline. Duplicating a layer copies its keyframes.
- Figma cannot animate layers inside an instance (ids like `I12:3;45:6`); the preview rejects them.
  Animate the instance itself, or hide that layer and animate a copy placed over it.
- `child` is only accepted by ops that use it; elsewhere it is an error rather than silently ignored.

```json
[
  { "op": "keyframes", "node": "12:34", "property": "OPACITY",
    "keys": [{ "t": 1.0, "v": 0, "ease": "EASE_OUT" }, { "t": 1.2, "v": 1 }] },
  { "op": "keyframes", "node": "12:34", "property": "SCALE_XY",
    "keys": [{ "t": 1.0, "v": { "x": 0.3, "y": 0.3 }, "ease": "EASE_OUT_BACK" }, { "t": 1.4, "v": { "x": 1, "y": 1 } }] },
  { "op": "retime", "node": "12:35", "by": 1.3 },
  { "op": "timeline", "node": "12:30", "duration": 6 }
]
```

### Sizes inside instances

Figma may ignore a width or height change on a layer inside an instance (seen on files with motion: the call
succeeds but the size stays). `set` now fails with a clear error in that case instead of reporting success.
To give instances different sizes of an inner layer (progress fill, glow, bar), drive the size by a variable:

```json
[
  { "op": "variables", "collection": "LB / Streak Fill", "modes": ["Normal", "At 5:00", "Urgent"],
    "vars": [{ "name": "Fill Width", "type": "FLOAT", "scopes": ["WIDTH_HEIGHT"],
               "values": { "Normal": 420, "At 5:00": 117, "Urgent": 98 } }] },
  { "op": "bind", "node": "<main component layer id>", "collection": "LB / Streak Fill", "fields": { "width": "Fill Width" } },
  { "op": "mode", "node": "<instance id>", "collection": "LB / Streak Fill", "mode": "At 5:00" }
]
```

`bind` with `fields` binds only the node given (add `deepFields` for its whole subtree). A mode set on a main
component is inherited by its instances; a mode set on an instance or frame overrides it there.

### Properties (`props`)

- **Basics:** `name`, `x`, `y`, `width`, `height`, `visible`, `locked`, `opacity`, `rotation`, `blendMode`, `clipsContent`
- **Corners:** `cornerRadius`, `topLeftRadius`, `topRightRadius`, `bottomLeftRadius`, `bottomRightRadius`
- **Paint:** `fills`, `strokes` (`"#RRGGBB"`, `"#RRGGBBAA"`, a list, `{ "type": "SOLID", "color": "#hex", "opacity": 0.5 }`, gradients as `{ "type": "GRADIENT_LINEAR", "stops": [{ "pos": 0, "color": "#hex" }] }`, or `null` for none), `strokeWeight`, `strokeAlign`
- **Effects:** `effects` (`{ "type": "DROP_SHADOW", "color": "#000000", "opacity": 0.25, "offset": { "x": 0, "y": 4 }, "radius": 12, "spread": 0 }`, `INNER_SHADOW`, `LAYER_BLUR`, `BACKGROUND_BLUR`, or `null`)
- **Auto-layout:** `layoutMode`, `itemSpacing`, `counterAxisSpacing`, `padding` (number or `[top, right, bottom, left]`), `paddingTop`…`paddingLeft`, `primaryAxisAlignItems`, `counterAxisAlignItems`, `primaryAxisSizingMode`, `counterAxisSizingMode`, `layoutSizingHorizontal`, `layoutSizingVertical`, `layoutWrap`, `layoutAlign`, `layoutGrow`, `layoutPositioning`
- **Text:** `characters`, `fontSize`, `fontName` (`{ "family", "style" }`), `fontFamily`, `fontStyle`, `lineHeight` (px, `"150%"`, `"AUTO"`), `letterSpacing` (px or `"2%"`), `textAlignHorizontal`, `textAlignVertical`, `textAutoResize`, `textCase`, `textDecoration`, `paragraphSpacing`

Values use Figma's own names (for example `"layoutMode": "HORIZONTAL"`, `"textAlignHorizontal": "CENTER"`).
`x`/`y` are relative to the containing frame. Text props apply to the whole text layer. A text layer
whose font is not installed on this Mac cannot be edited. Nothing outside this list can be set, and
no code is ever sent to the plugin.

## Security

- The relay listens on `localhost` only.
- Clients must send a secret token. The relay creates it on first start in `figma-bridge/.bridge-token`
  (readable only by you); the CLI reads it from there. Web pages open in your browser cannot read or
  edit your file. Nothing to set up.
- Optional: set `FIGMA_BRIDGE_TOKEN` to choose your own token; the relay and the CLI then use it
  instead of `.bridge-token`.
- Plugin connections from web-page origins are refused.
- Delete `.bridge-token` and restart the relay to make a new token.

## Notes

- The plugin must keep running; closing it disconnects (the relay reports `Figma plugin not connected`). Hiding the panel with **Hide** is fine.
- `find` searches only the current page by default; add `--all-pages` for the whole file.
- Default port is 3056. Change it with the `FIGMA_BRIDGE_PORT` environment variable, and also update
  `PORT` in `plugin/ui.html` and `allowedDomains` in the manifest.
- The relay listens on `localhost` only, so other devices on your network cannot read your files.
- For properties that vary within a node the plugin API returns `figma.mixed`; these are filtered
  out. Text nodes with mixed size/font get `font.mixed = true`, so don't treat the first
  character's values as the whole node's.
