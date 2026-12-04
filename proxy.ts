import { NextResponse, type NextRequest } from "next/server";

import { LANG_COOKIE, SESSION_COOKIE } from "./lib/cookies";
import { isLang } from "./lib/i18n";
import { publicUrl } from "./lib/public-url";
import { siteBase } from "./lib/server/site-base";

/**
 * UX only. The proxy cannot reach the database, so it can tell you that a
 * cookie is absent but never that one is valid -- the real check lives in
 * `requireUser()` at the data boundary. Treating this as the gate would be a
 * bug waiting to happen.
 */
const PUBLIC = [
  "/login",
  "/register",
  "/forgot",
  "/reset",
  "/verify",
  "/invite",
  "/s/",
  // Public profiles. Each one answers 404 until its owner turns it on.
  "/u/",
  // Posts are the one public thing with children: the index and every slug
  // under it. Prefix on purpose, and nothing signed-in lives under /blog.
  "/blog",
  // Both agent surfaces carry their own bearer token and have no session
  // cookie. Leave either out and the redirect below turns every agent call
  // into an HTML login page, which reads to a client as a broken server
  // rather than as a refusal.
  "/api/rpc",
  "/api/mcp",
  // Same reason, and the same trap: an export can be fetched with a bearer
  // token by a process acting for its owner, and that request carries no
  // cookie. Left out, the gate would answer an agent with an HTML login page
  // instead of the file. The route authenticates for itself, both ways.
  "/api/export",
  // Signing in with Google or GitHub starts and ends here, before there is a
  // session to have. Both routes decide for themselves what a caller may do.
  "/api/auth/",
  // An MCP client getting a token. Discovery, registration, the token and
  // revocation endpoints are called by a program with no cookie, and the
  // consent decision checks the session itself. Redirected to /login, every
  // one of them would answer a client with HTML.
  "/.well-known/oauth-",
  "/api/oauth/",
  // The consent page sends a signed-out visitor to /login itself, with the
  // way back attached; the generic redirect below would drop the query.
  "/oauth/authorize",
  // The container's own liveness check, which has no cookie and never will.
  // Redirected, it answers 307 to a runtime that only asked whether this
  // process can serve anything -- and a redirect is a perfectly healthy
  // answer, so the container would stay up with its database unreachable.
  "/api/health",
  // Metadata files. Redirecting these to /login silently breaks the favicon
  // and every social link preview, which is the sort of thing nobody notices
  // until somebody pastes the URL into Slack.
  "/icon.svg",
  "/apple-icon",
  "/manifest.webmanifest",
  "/opengraph-image.png",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  // The page backdrop, drawn behind the landing and the sign-in pages too.
  "/backdrop.svg",
  // The product screenshots the landing page shows somebody without an
  // account -- the one visitor they are for.
  "/screenshots/",
];

/**
 * Paths that are public and have no children.
 *
 * Kept apart from `PUBLIC` because the match below is a prefix match, so "/"
 * in that list would hand the entire application to anyone who asked. The
 * landing page lives at "/" and the dashboard lives behind it at the same
 * address, which is why this distinction has to exist at all.
 */
const PUBLIC_EXACT = [
  "/", "/about", "/contact", "/privacy",
  "/icons/google.svg",
  "/icons/github.svg",
  "/integrations/claude-code.svg",
  "/integrations/codex.svg",
  "/integrations/cursor.svg",
  "/integrations/visual-studio-code.svg",
];

/**
 * Pages where the response body depends on the viewer. A `Last-Modified`
 * header would either lie (the page is per-user) or force us to render before
 * we can answer, so these stay uncacheable.
 */
const NO_STORE = new Set([
  "/",
  "/login",
  "/register",
  "/forgot",
  "/reset",
  "/verify",
  "/account",
  "/report",
  "/me",
  "/search",
]);

/**
 * Static metadata routes we generate ourselves. They are safe to share between
 * crawlers for a short window, and a `Last-Modified` lets a 304 save the
 * round trip on the second crawl.
 */
const SHORT_CACHE = new Set(["/sitemap.xml", "/robots.txt", "/llms.txt"]);

/**
 * A share link, cached in the reader's own browser for a minute.
 *
 * Every view reads the project's tasks and their log, and this is the page
 * people paste somewhere and then reload. `private`, not `public`: the render
 * depends on the language cookie, so a shared cache keyed on the URL alone
 * would hand one reader another's language. That makes this a small win rather
 * than a defence -- the ceiling on what it reads and `sharePerIp` are the
 * defence -- but a refresh should not be a second full read.
 */
const SHORT_CACHE_PREFIXES = ["/s/", "/u/"];

/**
 * `?lang=en` — a link that arrives in the language it promises.
 *
 * Negotiation covers the browser that asks, but a launch post, a directory
 * listing or a message to one person needs a URL whose language does not depend
 * on the reader's settings. This makes the choice explicit, stores it like the
 * switcher does, and sends the reader on to the clean address so the parameter
 * does not travel any further or turn one page into two.
 */
function claimedLang(req: NextRequest): NextResponse | undefined {
  const asked = req.nextUrl.searchParams.get("lang");
  if (!isLang(asked)) return undefined;

  const url = req.nextUrl.clone();
  url.searchParams.delete("lang");
  const res = NextResponse.redirect(url);
  res.cookies.set(LANG_COOKIE, asked, {
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
    sameSite: "lax",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
  });
  return res;
}

/**
 * Paths a program calls on whichever host it was configured with. A redirect
 * would cost an agent its POST body on some clients, and Claude Code checks
 * that the protected-resource metadata names the host it asked.
 */
const MACHINE_PREFIXES = ["/api/", "/.well-known/"];

/**
 * The one corner of `/api/` a browser walks into: the Google and GitHub
 * sign-in start. It sets the state cookie, so started on the twin host it
 * fails at the callback exactly as a page there did. An old tab or a link
 * someone saved still reaches it on www.
 */
const BROWSER_API_PREFIXES = ["/api/auth/"];

const isMachinePath = (pathname: string): boolean =>
  MACHINE_PREFIXES.some((prefix) => pathname.startsWith(prefix)) &&
  !BROWSER_API_PREFIXES.some((prefix) => pathname.startsWith(prefix));

/**
 * One host for people: a page asked for on this site's twin (www or bare) is
 * sent to the configured origin.
 *
 * Both hosts served every page, but cookies are per host and every link back
 * from Google, GitHub and the mail is built from `publicUrl()`. A sign-in
 * started on www set its state cookie on www and came back to the bare host,
 * which could not read it: the sign-in failed on every attempt, and with no
 * password sign-up there was no other way in. Only GET and HEAD move, so a
 * form posted from a page that was already open is not turned into a redirect.
 */
function canonicalHost(req: NextRequest, pathname: string): NextResponse | undefined {
  if (req.method !== "GET" && req.method !== "HEAD") return undefined;
  if (isMachinePath(pathname)) return undefined;
  const configured = publicUrl();
  if (siteBase(req.headers) === configured) return undefined;
  return NextResponse.redirect(`${configured}${pathname}${req.nextUrl.search}`, 308);
}

/** Serve it, or send a visitor with no cookie to the login form. */
function gate(req: NextRequest, pathname: string): NextResponse {
  if (PUBLIC_EXACT.includes(pathname)) return NextResponse.next();
  if (PUBLIC.some((p) => pathname === p || pathname.startsWith(p)))
    return NextResponse.next();

  if (!req.cookies.get(SESSION_COOKIE)) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

/** Decorate a decision that has already been made. */
function cached(pathname: string, res: NextResponse): NextResponse {
  if (NO_STORE.has(pathname)) res.headers.set("Cache-Control", "private, no-store");
  else if (SHORT_CACHE.has(pathname)) {
    res.headers.set("Cache-Control", "public, max-age=300, must-revalidate");
    res.headers.set("Last-Modified", new Date().toUTCString());
  } else if (SHORT_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix)))
    res.headers.set("Cache-Control", "private, max-age=60");
  return res;
}

/**
 * What a server action id looks like: 42 hex characters, every one of the 37
 * in the build's server-reference manifest (checked 2026-10-16).
 */
const SERVER_ACTION_ID = /^[0-9a-f]{42}$/i;

/**
 * Refuse a `Next-Action` header no build could have issued, before Next does.
 *
 * Scanners send `Next-Action: x` around the clock -- about twenty an hour since
 * 2026-09-27, 6,649 by 2026-10-16. Next answers each with a three-line stack
 * trace on stderr, outside the JSON log, so a real error would arrive buried in
 * them. The answer is the same refusal; it just stops costing a stack trace.
 */
function malformedAction(req: NextRequest): NextResponse | undefined {
  const action = req.headers.get("next-action");
  if (action === null || SERVER_ACTION_ID.test(action)) return undefined;
  return new NextResponse("Bad Request", { status: 400 });
}

export default function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  const malformed = malformedAction(req);
  if (malformed) return malformed;

  // Before the language and the gate: both set or read cookies, and a cookie
  // set on the twin host is one the configured host never sees.
  const elsewhere = canonicalHost(req, pathname);
  if (elsewhere) return elsewhere;

  // Before everything else: it applies to any page, and the redirect it returns is
  // what the rules below should be deciding about.
  const claimed = claimedLang(req);
  if (claimed) return claimed;

  // The gate decides, then the headers decorate. Each cache rule used to
  // `return` its own fresh response, which meant a path in `NO_STORE` never
  // reached the gate at all -- `/account`, `/report` and `/search` are all in
  // that set, so the redirect below was dead for exactly the three pages it was
  // most obviously for. Nothing was reachable that should not have been, because
  // `requireUser()` is the real check and redirects on its own; what was broken
  // was the guarantee, and the trap it left. Adding a page to `NO_STORE` looks
  // like adding a header and silently removed it from the gate.
  return cached(pathname, gate(req, pathname));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
