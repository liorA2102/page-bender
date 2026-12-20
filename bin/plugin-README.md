# Page Bender

Mock a new feature on a real product page, from Claude. Page Bender freezes a page of a running
test copy of the product into an editable mock. Claude edits it in the product's own design while
you watch, and hands you a zip a developer can build from.

## What you need

- A Mac, with Google Chrome and Node.js 18 or later (`node --version` in Terminal).
- The VPN on, and a sign-in to a test copy of the product in Chrome.

## Install

1. In Claude Code, install the **page-bender** plugin from the team's marketplace:

   ```
   /plugin install page-bender@{{MARKETPLACE}}
   ```
2. Say **"set up Page Bender"**. Claude starts Page Bender (the first time takes about a minute)
   and asks for your team once.
3. Claude then shows you where the Chrome extension is. In Chrome, open `chrome://extensions`,
   turn on **Developer mode** (top right), click **Load unpacked** and pick that folder. Once.

## Use it

Say what you want, for example **"mock a review queue on the CMS apps page"**.

1. Claude finds a running test copy of the product and captures the page in a background tab.
   If the copy needs a sign-in, it gives you the link: sign in, then say so.
2. **"The page is captured, let's mock."** The mock opens in Claude's browser.
3. Ask for changes. The mock updates by itself after each one.
4. Say **"export the handoff"**. A zip lands in Downloads with the mock, what changed, the
   product's design rules, and the code (HTML and exact CSS) of every new or changed component.

## Good to know

- Page Bender only opens test copies (hosts with `.non-prod.` in their name), and blocks every
  request that would save or change anything there.
- Captures stay on your Mac, in `~/.page-bender`. They can hold real data from the product, so
  check a mock before you share it.
- After the plugin updates, press reload on Page Bender in `chrome://extensions` when Claude asks.
