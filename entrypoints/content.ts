/**
 * Rewrites Google Flow's route guards in its main JS bundle before the page
 * runs it, so the app stops redirecting to its "you can't use this" pages.
 *
 * The bundle is a parser-inserted <script id="base-js"> at the end of <body>.
 * We catch the element at document_start, cancel it, re-fetch the source
 * (gstatic allows CORS from flow.google.com), apply the patches, and run the
 * result in its place. The fetch is synchronous on purpose: it keeps the
 * bundle's original timing, so it still executes before DOMContentLoaded.
 */

// --- PATCH -----------------------------------------------------------------

/** The main app bundle on gstatic. Build hash and locale change per deploy. */
const APP_BUNDLE =
  /^https:\/\/www\.gstatic\.com\/_\/mss\/boq-labs-ai-sandbox\/_\/js\/k=boq-labs-ai-sandbox\.AiSandboxAngularFrontend\./;

/** Only the entry chunk; lazy chunks use other `m=` values and must be left alone. */
const MAIN_CHUNK = /\/m=_b$/;

/** Set by the bundle itself on its first line - our "has it already run?" sentinel. */
const APP_GLOBAL = 'default_AiSandboxAngularFrontend';

/**
 * All three redirects live in one router guard. Each is anchored on the route
 * string rather than on the minified identifiers around it, which Google's
 * minifier renames on most deploys (`l.Pa` -> `r.Pa` -> `t.Wa` so far).
 *
 * Every match of a pattern is replaced, and a pattern is used when it matches
 * between 1 and MAX_SITES times. It used to require exactly one match, which
 * is what broke v1.1.0: a December build added a second `/unavailable`
 * redirect (`if(!t.isSuccess())`, for when the status call fails) and the
 * pattern started matching twice, so it was skipped and both were left in
 * place. Route redirects get added and removed; the count is not a constant.
 * The cap is only there to stop a pattern that has gone wrong from rewriting
 * the bundle wholesale.
 *
 * The `\s*` between every token is not cosmetic: the minifier wraps lines at
 * whichever token boundary it reaches near its line limit, and one build put a
 * newline inside a call of exactly this shape -
 * `return new Iq(_.UG(f,\n"/age-restricted"))`. Without them, a wrap landing in
 * a matched span would silently cost us that bypass. They also let these
 * patterns run against a pretty-printed copy of the bundle, which is what you
 * get out of devtools when checking a new build by hand.
 *
 * The guard's own contract is: return `true` to let the navigation through, or
 * return a redirect object to send the user somewhere else.
 */
/** A pattern matching more sites than this is treated as broken, not as a find. */
const MAX_SITES = 5;

const PATCHES: Array<{ name: string; find: RegExp; replace: string }> = [
  {
    // if(!t.Wa())return new sp(_.oD(g,"/unsupported-country"))  ->  if(false)...
    name: 'unsupported-country',
    find: /if\s*\(\s*!\s*[\w$]+\s*\.\s*[\w$]+\s*\(\s*\)\s*\)\s*(?=return\s+new\s+[\w$]+\(\s*_\s*\.\s*[\w$]+\(\s*[\w$]+\s*,\s*"\/unsupported-country"\s*\))/g,
    replace: 'if(false)',
  },
  {
    // Two sites as of the December build, and the whole return goes at both:
    //
    //   if(!t.isSuccess())return new sp(_.oD(g,"/unavailable"))  ->  ...return!0
    //   case 4:case 5:case 6:case 8:return new sp(...)           ->  ...return!0
    //
    // `return!0` is the guard's "allow" value and stays valid wherever the
    // original return was, which a condition rewrite or a `break` would not:
    // the first site is an early return and the second is a switch case.
    //
    // It also matters that this one returns instead of falling through. When
    // the status call has failed, `t`'s other accessors are not meaningful -
    // the next line asks `t.Ta()` for age-restriction and would send us to
    // /age-restricted on a `undefined` answer. Returning here skips that.
    name: 'unavailable',
    find: /return\s+new\s+[\w$]+\(\s*_\s*\.\s*[\w$]+\(\s*[\w$]+\s*,\s*"\/unavailable"\s*\)\s*\)/g,
    replace: 'return!0',
  },
  {
    // if(_.lAa(h))return new sp(g.rC(["/unsupported-browser"],...))  ->  if(false)...
    // `h` is navigator.userAgent. Neutralising the test, instead of returning
    // early, leaves the rest of the guard running as usual.
    name: 'unsupported-browser',
    find: /if\s*\(\s*(?:_\s*\.\s*)?[\w$]+\(\s*[\w$]+\s*\)\s*\)\s*(?=return\s+new\s+[\w$]+\(\s*[\w$]+\s*\.\s*[\w$]+\(\s*\[\s*"\/unsupported-browser"\s*\])/g,
    replace: 'if(false)',
  },
];

// ---------------------------------------------------------------------------

const TAG = '[google-flow-fix]';

export default defineContentScript({
  matches: ['https://flow.google.com/*'],
  runAt: 'document_start',
  // MAIN: the patched bundle has to run in the page's own realm.
  world: 'MAIN',
  main() {
    try {
      patchUploadAccount();
    } catch (error) {
      console.error(TAG, 'could not install the upload account fix:', error);
    }

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!isAppBundle(node)) continue;
          observer.disconnect();
          try {
            patchBundle(node);
          } catch (error) {
            console.error(TAG, 'left the page unpatched:', error);
          }
          return;
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => observer.disconnect(), { once: true });
  },
});

// --- UPLOAD ACCOUNT --------------------------------------------------------
// With several Google accounts signed in, Flow runs as one of them under
// /u/N/ and its RPCs carry that prefix. Its media uploads
// (POST /upload/v1/flow/upload/video/<project>) do not: they carry no /u/N
// and no authuser, so the upload server authenticates them as account 0 and
// answers 403 "User does not have access to project ...". We put the account
// back on every same-origin /upload/ request, as both the `authuser` query
// parameter and the X-Goog-AuthUser header. The requests are same-origin,
// so the extra header needs no CORS preflight.
//
// This hooks XMLHttpRequest and fetch rather than patching the bundle, so it
// survives minifier renames. It is installed at document_start, before the
// bundle runs, so the bundle only ever sees the hooked versions.

/** The signed-in account index from the page URL (/u/4/project/... -> "4"). */
function currentAuthUser(): string | null {
  return /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1] ?? null;
}

/** A same-origin upload URL with `authuser` added, or null if it isn't one. */
function uploadUrl(raw: string | URL): URL | null {
  let url: URL;
  try {
    url = new URL(raw, location.href);
  } catch {
    return null;
  }
  if (url.origin !== location.origin || !url.pathname.startsWith('/upload/')) return null;
  const authUser = currentAuthUser();
  if (authUser !== null && !url.searchParams.has('authuser')) url.searchParams.set('authuser', authUser);
  return url;
}

function patchUploadAccount() {
  const isUpload = new WeakSet<XMLHttpRequest>();
  const { open, send } = XMLHttpRequest.prototype;

  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const upload = uploadUrl(url);
    if (upload) isUpload.add(this);
    else isUpload.delete(this);
    return (open as (...args: unknown[]) => void).call(this, method, upload ? upload.href : url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;

  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const authUser = currentAuthUser();
    if (isUpload.has(this) && authUser !== null) {
      try {
        this.setRequestHeader('X-Goog-AuthUser', authUser);
      } catch {
        // Already sent or not opened: leave it to the page's own error path.
      }
    }
    return send.call(this, body);
  };

  const originalFetch = window.fetch;
  window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    // Flow's uploader uses XHR; this covers plain-URL fetches in case that
    // changes. Request objects pass through untouched (their bodies are
    // one-shot streams, and rebuilding one is not worth the risk).
    const authUser = currentAuthUser();
    const upload = input instanceof Request ? null : uploadUrl(input);
    if (!upload || authUser === null) return originalFetch.call(this, input, init);
    const headers = new Headers(init?.headers);
    headers.set('X-Goog-AuthUser', authUser);
    return originalFetch.call(this, upload.href, { ...init, headers });
  } as typeof window.fetch;

  if (currentAuthUser() !== null) console.info(TAG, 'uploads will use account', currentAuthUser());
}

// ---------------------------------------------------------------------------

function isAppBundle(node: Node): node is HTMLScriptElement {
  if (!(node instanceof HTMLScriptElement) || !node.src) return false;
  return APP_BUNDLE.test(node.src) && (node.id === 'base-js' || MAIN_CHUNK.test(node.src));
}

function patchBundle(original: HTMLScriptElement) {
  const url = original.src;
  const parent = original.parentNode;
  if (!parent) return;

  // If the bundle already executed we must not run a second copy of it.
  if (APP_GLOBAL in window) {
    console.warn(TAG, 'bundle already executed, skipping:', url);
    return;
  }

  // Synchronous: nothing else can run on this thread until it returns, so the
  // original script cannot slip through while we are fetching.
  const source = fetchSync(url);
  const { code, applied, missed } = applyPatches(source);

  // Nothing to gain from swapping in an identical bundle, so don't take the risk.
  if (applied.length === 0) {
    console.warn(TAG, 'no pattern matched, leaving the page alone:', url);
    return;
  }

  // Build both elements before touching the DOM. Anything that throws in here
  // (Trusted Types, mainly) then leaves the original in place, and the page
  // still boots - just unpatched.
  const twin = inertTwin(original);
  const patched = document.createElement('script');
  patched.nonce = original.nonce;
  setText(patched, code);

  const next = original.nextSibling;
  original.remove(); // cancels the pending parser-blocking execution
  parent.insertBefore(twin, next); // stand-in #base-js for lazy-chunk URLs
  parent.insertBefore(patched, next);

  console.info(TAG, 'bypassed:', applied.join(', '));
  if (missed.length) console.warn(TAG, 'patterns that need updating:', missed.join(', '), url);
}

function applyPatches(source: string) {
  const applied: string[] = [];
  const missed: string[] = [];
  let code = source;

  for (const { name, find, replace } of PATCHES) {
    const hits = countMatches(code, find);
    if (hits >= 1 && hits <= MAX_SITES) {
      code = code.replace(find, replace);
      applied.push(hits === 1 ? name : `${name} x${hits}`);
    } else {
      missed.push(`${name} (${hits} matches)`);
    }
  }

  return { code, applied, missed };
}

function countMatches(source: string, find: RegExp): number {
  const global = new RegExp(find.source, find.flags.includes('g') ? find.flags : `${find.flags}g`);
  return (source.match(global) ?? []).length;
}

function fetchSync(url: string): string {
  const request = new XMLHttpRequest();
  request.open('GET', url, false);
  request.send();
  if (request.status !== 200) throw new Error(`${url} returned ${request.status}`);
  return request.responseText;
}

/** A copy that keeps the attributes but can never fetch or execute. */
function inertTwin(original: HTMLScriptElement): HTMLScriptElement {
  const twin = document.createElement('script');
  twin.type = 'application/json';
  for (const { name, value } of Array.from(original.attributes)) {
    // `src` is a TrustedScriptURL sink, so it cannot go through setAttribute.
    if (name !== 'type' && name !== 'src') twin.setAttribute(name, value);
  }
  twin.nonce = original.nonce;
  setSrc(twin, original.src);
  return twin;
}

// --- Trusted Types ---------------------------------------------------------
// flow.google.com enforces `require-trusted-types-for 'script'`, so a script
// element's text and src both have to be assigned trusted values. Its CSP has
// no `trusted-types` directive, which leaves policy names unrestricted.

type Policy = { createScript(s: string): unknown; createScriptURL(s: string): unknown };
let policy: Policy | undefined;
let policyTried = false;

function trustedTypes(): Policy | undefined {
  if (policyTried) return policy;
  policyTried = true;
  const factory = (globalThis as { trustedTypes?: any }).trustedTypes;
  if (!factory?.createPolicy) return undefined; // not enforced, raw strings are fine
  try {
    policy = factory.createPolicy('google-flow-fix', {
      createScript: (s: string) => s,
      createScriptURL: (s: string) => s,
    });
  } catch (error) {
    console.warn(TAG, 'could not create a trusted types policy:', error);
  }
  return policy;
}

function setText(script: HTMLScriptElement, code: string) {
  const trusted = trustedTypes();
  (script as unknown as { text: unknown }).text = trusted ? trusted.createScript(code) : code;
}

function setSrc(script: HTMLScriptElement, url: string) {
  const trusted = trustedTypes();
  (script as unknown as { src: unknown }).src = trusted ? trusted.createScriptURL(url) : url;
}
