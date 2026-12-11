# Google Flow Fix — unsupported-country, unavailable, unsupported-browser

A tiny browser extension that stops [Google Flow](https://flow.google.com) from
redirecting you to its **"not available in your country"**, **"unavailable"** and
**"unsupported browser"** pages.

Flow decides whether to show you those pages in the browser, in its own JavaScript —
all three come out of a single router guard. This extension rewrites the three lines
that make those calls, so the app loads normally instead of bouncing you to
`/unsupported-country`, `/unavailable` or `/unsupported-browser`.

It also fixes **video uploads failing with 403** when you're signed in to several
Google accounts and use Flow as one that isn't the default (a `/u/1/`, `/u/2/`, …
address). See [Multi-account uploads](#multi-account-uploads).

## Why you might want it

- **The app loads.** No redirect to any of the three dead ends, so you get the real UI.
- **Nothing to configure.** No popup, no options page, no account, no sign-in. Install
  it and open Flow.
- **No proxy, no VPN.** Nothing is routed anywhere; the patch happens locally in your
  browser, on page load.
- **Nothing is collected.** The extension has no network access of its own, no storage,
  and no telemetry. It requests **zero permissions** beyond running on `flow.google.com`
  — check `manifest.json` in the zip, it's four lines.
- **Small and auditable.** About 12 kB, one source file, no dependencies shipped.

## Install

Grab the latest zip from the [Releases](../../releases) page.

### Chrome, Edge, Brave, or any Chromium browser

1. Download `google-flow-fix-<version>-chrome.zip` and unzip it.
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode**, top right.
4. Click **Load unpacked** and pick the unzipped folder.
5. Open <https://flow.google.com>.

Keep the unzipped folder where it is — the browser loads the extension from that
folder every time it starts, so deleting it uninstalls the extension. To update, remove
the old entry and repeat with the new zip.

## Usage

There's nothing to use. Open <https://flow.google.com> and the page loads patched. With
devtools open you'll see one line naming what it bypassed:

```
[google-flow-fix] bypassed: unsupported-country, unavailable, unsupported-browser
```

If a Google deploy breaks one of the patterns, the console says which, the other
bypasses still apply, and Flow keeps working the way it did without the extension.

## How it works

Four substitutions in Flow's main bundle, all inside the same router guard:

```js
// 1. failed status call -> `return!0` is the guard's own "allow" value
if(!t.isSuccess())return new sp(_.oD(g,"/unavailable"))   // before
if(!t.isSuccess())return!0                                // after

// 2. region gate
if(!t.Wa())return new sp(_.oD(g,"/unsupported-country"))   // before
if(false)  return new sp(_.oD(g,"/unsupported-country"))   // after

// 3. account/status gate
case 4:case 5:case 6:case 8:return new sp(_.oD(g,"/unavailable"))   // before
case 4:case 5:case 6:case 8:return!0                               // after

// 4. user-agent gate
if(_.lAa(h))return new sp(g.rC(["/unsupported-browser"],...))   // before
if(false)   return new sp(g.rC(["/unsupported-browser"],...))   // after
```

The minified names above are from one particular build and are not matched on — Google
renames them constantly (`l.Pa` → `r.Pa` → `t.Wa` so far). Each pattern is anchored on
the route string instead, and tolerates the line wrapping the minifier inserts at
arbitrary token boundaries.

A pattern replaces **every** site it matches, and is used when it matches between 1 and
5 times. Substitutions 1 and 3 above are the same pattern, matching two sites. That
matters: it used to require exactly one match, and a December build added the
`if(!t.isSuccess())` redirect, which made that pattern match twice and get skipped —
so Flow started redirecting to `/unavailable` again.

What this does *not* survive is Google renaming the route strings themselves, or
reshaping a condition past what the pattern allows. Then the pattern misses, the
console says which one, and you're back to the page you'd get without the extension.

## Multi-account uploads

With several Google accounts signed in, Flow runs as one of them under `/u/N/`, and
its normal requests carry that prefix. Its upload request
(`POST /upload/v1/flow/upload/video/<project>`) doesn't: it names no account, so the
upload server uses your default account (`/u/0/`), which doesn't own the project:

```
403 Forbidden — User does not have access to project <project id>
```

Clearing cookies only appears to fix it because the account you sign back in with
becomes account 0.

The extension hooks `XMLHttpRequest` and `fetch` before Flow's code runs, and adds the
account from the page address to every same-origin `/upload/` request, as both
`?authuser=N` and an `X-Goog-AuthUser: N` header. It doesn't patch the bundle, so
Google renaming minified code doesn't affect it. On a `/u/N/` page the console shows:

```
[google-flow-fix] uploads will use account N
```

## Build from source

Needs [Node](https://nodejs.org) 20+ and [pnpm](https://pnpm.io). Built with
[WXT](https://wxt.dev).

```sh
pnpm install
pnpm dev          # launches a browser with the extension loaded, hot reload
pnpm build        # -> .output/chrome-mv3/
pnpm zip          # -> .output/google-flow-fix-<version>-chrome.zip
pnpm compile      # typecheck
```

Append `:firefox` to `dev`, `build`, or `zip` for the Firefox build.

Everything deploy-specific — the URL patterns and the substitutions themselves — is in
the `--- PATCH ---` block at the top of [entrypoints/content.ts](entrypoints/content.ts).
That's the only place to edit when a Google deploy breaks a match.
