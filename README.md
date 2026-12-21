# Page Bender

Freeze a live page into a standalone, editable HTML mock. Then prototype on
it with Claude — new layouts, new copy, new components — without touching
the real app. Export a clean diff or the finished HTML when you're done.

A Chrome extension (capture + in-page toolbar) plus a local Node server
(the Claude Agent SDK session that does the editing).

## How it works

1. **Capture** — click the extension on any live page. It clones the real
   DOM and copies the page's real CSS/fonts into one file. No auth, no live
   JS — the frozen copy has no dependency on the original site once made.
2. **Prototype** — describe a change in plain language in the mock's
   toolbar. Claude edits the markup directly, in place. For a product Page
   Bender knows, it learns that product's design system in the background
   while you look at the copy, so new parts, and whole new screens inside
   the product's own navigation, come out in the product's look.
3. **Export** — pull a diff for handoff, or download the finished HTML on
   its own.

## Requirements

- macOS
- [Node.js](https://nodejs.org)
- Google Chrome
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and
  logged in — the server runs the editing agent through your own login, no
  separate API key needed

## Setup

```
git clone https://github.com/liorA2102/page-bender.git
cd page-bender/server
./setup.command
```

macOS will likely say `setup.command` "cannot be opened because it is from
an unidentified developer" — expected for a script outside the App Store,
not a sign anything's wrong. Right-click (or Control-click) the file and
choose **Open** instead of double-clicking; it only asks once, and clears
itself for good once the script runs successfully.

`setup.command` installs the server as a background (launchd) agent so
it's always running, checks that Node and the Claude Code CLI are present,
and opens Chrome + Finder to the extension folder for the last step:

1. In the `chrome://extensions` tab that opens, turn on **Developer Mode**
   (top-right).
2. Click **Load unpacked**.
3. Pick the folder that's already highlighted in Finder: `~/.page-bender/extension`,
   a copy setup makes with the server's secret token beside it. The token is
   never written into this repo. Run setup again after changing the extension's
   code, then press reload on it in `chrome://extensions`.

The extension's ID is fixed by a key in its manifest, so it is the same
on every machine and from any folder.

### Running the server without the background agent

`node server/start.mjs` starts the server only if it isn't already
running, installing its packages on first use. Add `--data <folder>` (or
set `PAGE_BENDER_DATA`) to keep mocks, design systems and settings
outside the code folder. Run from a git checkout without either, they
stay in the checkout as before.

### Updating

```
git pull
./server/setup.command
```

### Uninstalling

```
./server/uninstall.command
```
(then remove the extension from `chrome://extensions` manually)

### Learning a product's design system (optional)

Page Bender can find a running non-prod copy of a product and learn its
design system there: a quick learn of a few pages after every capture, and a
full one from "Generate design system" in the editor. It drives that copy in
background tabs of your Chrome, never prod, with every write blocked. It asks your team's one-click
environment service through Claude Code, so that service's MCP server must be
set up and signed in there. Copy `server/environments.example.json` to
`server/environments.local.json` and fill in your products' host pattern (kept
out of git). It never creates or changes an environment; it only picks one
that's already running.

## Before you install

The server runs the editing agent with full tool access, including shell
commands, and no sandbox — a deliberate trade-off for how capable the
editing feels, not an oversight. Only install this on a machine you're
comfortable with that.

## Status

Actively developed — see [PLAN.md](PLAN.md) for the running design log.
