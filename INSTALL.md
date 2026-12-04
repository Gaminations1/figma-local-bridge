# Figma Local Bridge (Mac)

Read and edit the file open in Figma Desktop. No Figma MCP. No REST API. No token. No quota.

If you are Cursor or Claude and the user gives you this file, do the steps. Do not call Figma MCP or `api.figma.com`.

This folder must contain `figma-bridge/bridge/server.ts` and `figma-bridge/bridge/plugin/manifest.json`. Run all commands below from `figma-bridge/`.

## Setup

1. Install bun if `bun --version` fails:

```bash
curl -fsSL https://bun.sh/install | bash
```

Open a new terminal. If `bun` is still missing, use `~/.bun/bin/bun`.

2. From this folder, start the server and leave it running:

```bash
~/.bun/bin/bun run bridge/server.ts
```

It listens on `localhost:3056`. On first start it creates `.bridge-token`; the CLI reads it automatically. When the plugin connects it prints `Figma plugin connected`.

3. Ask the user to do this once in **Figma Desktop** (not the browser). You cannot click this for them.

- **Plugins → Development → Import plugin from manifest…**
- Choose `bridge/plugin/manifest.json` in this folder.

4. Ask the user to open the design file, run **Plugins → Development → Figma Local Bridge**, and leave it running. The panel's **Hide** button hides it without disconnecting (`bun bridge/cli.ts panel show` brings it back). The panel must say **Connected to bridge :3056**.

A view-only file cannot be read. The user must **File → Duplicate** it into their drafts, then run the plugin on the copy.

## Check

```bash
~/.bun/bin/bun bridge/cli.ts info
```

This prints the open file name and pages. Then ask the user to click a layer and run:

```bash
~/.bun/bin/bun bridge/cli.ts sel
```

## When the user pastes a Figma link

1. Read `node-id`. `32538-124569` means `32538:124569`. A `;` in the id stays. Quote the id.
2. The plugin reads only the file where its panel is open.
3. Run:

```bash
~/.bun/bin/bun bridge/cli.ts dump --node "<id>" --out node --depth 3
```

4. Read `out/figma/node.json`. Reply with name, size, text, font, color, radius, and layout.

## Editing

Edits are a preview unless `--apply` is added. Show the user the preview, then apply. Each request is one undo step (Cmd+Z in Figma).

```bash
~/.bun/bin/bun bridge/cli.ts set  --node "<id>" --props '{"fills":"#FF8800"}' --apply
~/.bun/bin/bun bridge/cli.ts text --node "<id>" --text "New text" --apply
~/.bun/bin/bun bridge/cli.ts edit --file ops.json --apply
```

All operations and properties are listed in `bridge/README.md` under "Editing".

## If it fails

| Result | Do this |
|---|---|      
| `bun: command not found` | Install bun. Use `~/.bun/bin/bun` |
| cannot connect to `:3056` | Start `bun run bridge/server.ts` |
| `Figma plugin not connected` | User must open the plugin panel and leave it open |
| nothing selected | User must click a layer, then run `sel` again |
| view-only / permission error | User must duplicate the file and run the plugin on the copy |
| `Dev Mode is read-only` | User must switch the file to Design mode |
| font not installed | That text layer cannot be edited on this Mac |
| `No token file` / cannot connect but server running | Restart `bun run bridge/server.ts`; it creates `.bridge-token` |
