---
name: mock-product-page
description: Mock a new feature on a real product page from Claude, with Page Bender. Captures the page (or several pages) from a running non-prod copy of the product, or reuses an earlier capture, then edits the mock in the product's own design language while the user watches it in Claude's browser, and exports the handoff zip plus a shareable link. Use when the user says "mock this in <product>", "let's mock", "page bender", "bend this page", "capture <page> and mock", "mock a feature on <page>", "export the mock", "give me the handoff", or shares a product page URL and wants to change it. Not for building a product's full design system from scratch (that is page-bender-mocker, job A) or for real product UI code.
---

# Page Bender

The user describes a feature; you build it on a frozen copy of a real product page, so it looks
like the product shipped it. The Page Bender tools do the browser work. You do the editing,
directly in the mock's HTML file.

## The flow

1. **Set up.** Call `setup`. If `ready` is false, give the user its `todo` in one line (load or
   reload the extension in Chrome) and wait for them. Don't go on without a ready extension.
   If `settings.todo` is there, call `setup` again with `me` (the user's work email, which you
   usually know) and `team` (ask the user once, in one short question). This happens once.

2. **Reuse or capture.** Call `list_captures` with a word from the page (its title or path). If
   the page is already there, ask in one question: use that capture (say its date, and whether it
   was edited) or capture a fresh copy. Never capture again without asking.

3. **Find a copy (fresh captures only).** Call `find_copy` with `page_url` (or `product`). When it
   answers that the list is needed, call the list tool it names, through the MCP gateway, and call
   `find_copy` again passing that result as `environments`. Always pass a fresh list, since copies
   come and go daily. If the list tool needs signing in, tell the user to run `/mcp` and wait.
   - `pick.signedIn: false`: ask the user to sign in at `https://<pick.host>/` in Chrome, then
     continue.
   - No copy running: say so. Page Bender never creates, wakes or changes an environment.
   - Build the URLs to capture on `pick.host`: the same path as the page the user named.

4. **Capture.** Call `capture` with the URL or URLs (one call takes up to ten; a whole product
   area is several pages, captured in one call). The tabs open in the background of the user's
   Chrome and close by themselves. A sign-in error: ask the user to sign in, then retry once.

5. **Fix the gaps first.** If a capture came back with `gaps`, call `mock_context`, compare the
   capture screenshot with the page, and fix what the capture missed (a font, a stylesheet) in the
   working file before any feature work.

6. **Hand over.** Say exactly: **"The page is captured, let's mock."** followed by the mock's
   link, and open that link in Claude's built-in browser (the preview tools take a `url`). The
   link is the live view: no editor bar, and it reloads itself within a second of each edit,
   keeping the scroll position and the screen that is showing. Links in the mock stay put.

7. **Mock.** Before the first edit of a mock, call `mock_context` and follow its design
   language. If it answers with `learning`, the product's design system is being learned in the
   background: start from the page's own design and call `mock_context` again after about a
   minute to pick the design system up. Then, for each request:
   - Edit `workingFile` directly. Match the size of the edit to the ask.
   - Use the product's own parts and measured values. Never a colour, font, size or radius the
     page doesn't use. A new component is built the way the page's library builds it.
   - The browser reloads by itself: after the edit, look at it (a screenshot) before saying it's
     done. Never reload it yourself.
   - For a request that spans several screens, propose the screen list first and wait.

8. **Export.** When the user says it's done:
   1. Write `CHANGES.md` into the mock's folder (`changesFile` from `mock_context`): one bullet
      per change, what it is and where, with real class names. Written for whoever builds it.
   2. Call `export_handoff`. It writes the handoff zip and the standalone mock HTML into
      `~/Downloads` (or a folder the user names). The zip also carries `components/`: every new
      or changed component's HTML and exactly the CSS that styles it, found by comparing the mock
      with its capture. Its `index.md` flags classes no rule on the page styles: fix those in the
      mock first if they were meant to be styled.
   3. Publish the standalone HTML as a private artifact, then give the user the link and the
      zip's path. The artifact starts private: the user decides who sees it.
   4. Before publishing, say in one line that captures can hold real data from the product (names,
      numbers, customers), so they should check the page before sharing the link.

## Limits Page Bender enforces (never work around them)

- Only https hosts ending in `.non-prod.us-west-2.int.isappcloud.com` can be opened. Given a prod URL, find the
  non-prod copy (step 3); never ask the user to open prod.
- Every write request (POST, PUT, PATCH, DELETE) from a driven tab is blocked, so pages that read
  with POST show empty data. Say what came up empty; don't try to fill it from elsewhere.
- Never type credentials. A sign-in page means the user signs in.
- Captures and mocks stay on this machine. The only thing published is the artifact in step 8,
  on the user's word. Never commit or post them anywhere else.
- If Chrome shows "Page Bender started debugging this browser" and the user presses Cancel, the
  capture stops: say so and stop.
