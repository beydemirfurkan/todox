import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import proxy from "./proxy";
import { LANG_COOKIE, SESSION_COOKIE } from "./lib/cookies";

/**
 * The session gate, as a request meets it.
 *
 * This file had no test and the failure modes at either end of it are the two
 * worst the app has. Its own comment says a `"/"` in `PUBLIC` "would hand the
 * entire application to anyone who asked", because the match is a *prefix*
 * match; and leaving an agent surface out turns every tool call into an HTML
 * login page, which reads to a client as a broken server rather than a refusal.
 * Neither shows up as an error. One is a breach and the other is a silent
 * outage, so both are asserted here by name.
 *
 * The gate is UX only -- `requireUser()` in `lib/session.ts` is what actually
 * refuses -- but a hole here is still what decides whether a stranger is handed
 * a page to look at.
 */

/** Enough of a NextRequest for the function under test: a URL and cookies. */
const request = (
  path: string,
  cookies: Record<string, string> = {},
  headers: Record<string, string> = {},
) => {
  const url = new URL(`https://todox.dev${path}`);
  return {
    nextUrl: Object.assign(url, { clone: () => new URL(url.toString()) }),
    cookies: { get: (name: string) => (name in cookies ? { value: cookies[name] } : undefined) },
    headers: new Headers(headers),
  } as unknown as Parameters<typeof proxy>[0];
};

const signedIn = { [SESSION_COOKIE]: "a-session" };

const location = (res: ReturnType<typeof proxy>) => res.headers.get("location");
const redirected = (res: ReturnType<typeof proxy>) => res.status >= 300 && res.status < 400;

describe("the gate on a signed-out visitor", () => {
  it("sends a private page to the login form", () => {
    const res = proxy(request("/report"));
    expect(redirected(res)).toBe(true);
    expect(location(res)).toContain("/login");
  });

  it.each(["/p/todox", "/p/todox/t/12", "/account", "/search", "/report", "/me"])(
    "does not hand out %s",
    (path) => {
      expect(location(proxy(request(path)))).toContain("/login");
    },
  );

  it("drops the query string on the way to /login", () => {
    // Whatever was being asked for is not the login form's business, and a
    // parameter carried across is a parameter that can be reflected back.
    const res = proxy(request("/report?period=month&project=todox"));
    expect(location(res)).not.toContain("period");
  });
});

describe("what stays reachable without a session", () => {
  it.each(["/", "/about", "/contact", "/privacy"])("serves %s", (path) => {
    expect(redirected(proxy(request(path)))).toBe(false);
  });

  it.each(["/blog", "/blog/six-weeks-on-our-own-log"])(
    "serves %s, because a post is for whoever finds the link",
    (path) => {
      expect(redirected(proxy(request(path)))).toBe(false);
    },
  );

  it.each(["/login", "/register", "/forgot", "/reset", "/verify", "/invite"])(
    "serves %s, because a signed-out visitor is the only one who wants it",
    (path) => {
      expect(redirected(proxy(request(path)))).toBe(false);
    },
  );

  it.each(["/api/rpc", "/api/mcp", "/api/export"])(
    "lets %s answer for itself rather than redirecting it",
    (path) => {
      // Both carry a bearer token and never a cookie. Redirected, an agent gets
      // HTML where it expected JSON and reports a broken server.
      expect(redirected(proxy(request(path)))).toBe(false);
    },
  );

  it("lets the container's own health check through", () => {
    // A 307 is a perfectly healthy answer to "can you serve anything", so a
    // redirect here keeps a container up with its database unreachable.
    expect(redirected(proxy(request("/api/health")))).toBe(false);
  });

  it.each(["/icon.svg", "/backdrop.svg", "/opengraph-image.png", "/robots.txt", "/sitemap.xml", "/llms.txt"])(
    "serves %s, so previews and crawlers are not sent to a login form",
    (path) => {
      expect(redirected(proxy(request(path)))).toBe(false);
    },
  );

  it("serves the screenshots the landing page shows a signed-out visitor", () => {
    expect(redirected(proxy(request("/screenshots/task-log.jpg")))).toBe(false);
  });

  it.each([
    "/icons/google.svg",
    "/icons/github.svg",
    "/integrations/claude-code.svg",
    "/integrations/codex.svg",
    "/integrations/cursor.svg",
    "/integrations/visual-studio-code.svg",
  ])("serves %s before sign-in", (path) => {
    expect(redirected(proxy(request(path)))).toBe(false);
  });

  it("serves a share link and its children", () => {
    expect(redirected(proxy(request("/s/abc123")))).toBe(false);
  });

  it("serves the app manifest and the home-screen icon to somebody signed out", () => {
    // A phone fetches both before anyone has signed in; redirected, "Add to
    // Home Screen" saves a login page's HTML as the app.
    expect(redirected(proxy(request("/manifest.webmanifest")))).toBe(false);
    expect(redirected(proxy(request("/apple-icon")))).toBe(false);
  });

  it("serves a public profile to somebody signed out", () => {
    // The page answers 404 itself until its owner turns it on; the gate must
    // not answer first with a login page, which would say the path is real.
    expect(redirected(proxy(request("/u/demo")))).toBe(false);
  });

  it("does not open a signed-in page that merely starts with u", () => {
    expect(location(proxy(request("/usage")))).toContain("/login");
  });
});

describe("the prefix match, which is the dangerous part", () => {
  it("does not treat the dashboard as public because the landing page is", () => {
    // "/" and the dashboard are the same address. `PUBLIC_EXACT` exists only to
    // stop "/" being matched as a prefix -- if it ever moves into `PUBLIC`,
    // every path in the app matches it and this is the test that says so.
    expect(location(proxy(request("/p/secret")))).toContain("/login");
  });

  it("does not let a private path win by starting like a public one", () => {
    // `/searchable` is not `/search`; `/logins` is not `/login`. The concern is
    // the other direction too: a public entry must not open a private sibling.
    expect(location(proxy(request("/accounts-payable")))).toContain("/login");
    expect(location(proxy(request("/reportage")))).toContain("/login");
    expect(location(proxy(request("/integrations/codex.svg/settings")))).toContain("/login");
  });
});

describe("cache headers", () => {
  it("marks a signed-in page uncacheable", () => {
    // These render one account's rows. A shared cache holding one is the
    // failure worth spending a header on.
    const res = proxy(request("/report", signedIn));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("keeps the brain page out of every cache: it is one person's profile", () => {
    const res = proxy(request("/me", signedIn));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("lets crawlers share the metadata routes for a short window", () => {
    const res = proxy(request("/robots.txt"));
    expect(res.headers.get("cache-control")).toContain("public");
    expect(res.headers.get("last-modified")).toBeTruthy();
  });

  it("caches a share link privately, never publicly", () => {
    // The render depends on the language cookie, so a shared cache keyed on the
    // URL alone would hand one reader another reader's language.
    const res = proxy(request("/s/abc123"));
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("caches a public profile privately, like a share link", () => {
    const res = proxy(request("/u/demo"));
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("keeps a share link reachable while caching it", () => {
    // The cache branch returns early, so it has to be a pass-through and not an
    // accidental gate of its own.
    expect(redirected(proxy(request("/s/abc123")))).toBe(false);
  });
});

describe("?lang=", () => {
  it("stores the choice and sends the reader to the clean address", () => {
    // A launch post or a directory listing needs a URL whose language does not
    // depend on the reader's settings; the parameter must not travel further.
    const res = proxy(request("/?lang=en"));
    expect(redirected(res)).toBe(true);
    expect(location(res)).not.toContain("lang");
    expect(res.cookies.get(LANG_COOKIE)?.value).toBe("en");
  });

  it("runs before the gate, so the redirect is not a login redirect", () => {
    const res = proxy(request("/report?lang=tr"));
    expect(location(res)).not.toContain("/login");
    expect(res.cookies.get(LANG_COOKIE)?.value).toBe("tr");
  });

  it("ignores a language it does not have", () => {
    // Anything else is a stranger's string; storing it would put an unknown
    // value in the cookie every later request reads.
    const res = proxy(request("/?lang=klingon"));
    expect(res.cookies.get(LANG_COOKIE)).toBeUndefined();
  });
});

/**
 * A request as it reaches the app behind the proxy: the host the visitor typed
 * is in `x-forwarded-host`, and the method decides whether it may move.
 */
const arriving = (path: string, host: string, method = "GET") =>
  Object.assign(request(path, {}, { "x-forwarded-host": host }), { method });

describe("one host for people", () => {
  beforeEach(() => vi.stubEnv("TODOX_PUBLIC_URL", "https://todox.dev"));
  afterEach(() => vi.unstubAllEnvs());

  it("sends a page asked for on www to the configured host, query and all", () => {
    // Google and GitHub return to the configured host, so a sign-in started on
    // www left its state cookie where the callback could not read it.
    const res = proxy(arriving("/login?next=%2Finvite%3Ftoken%3Dabc", "www.todox.dev"));
    expect(res.status).toBe(308);
    expect(location(res)).toBe("https://todox.dev/login?next=%2Finvite%3Ftoken%3Dabc");
  });

  it("moves the consent page too, so iss and the sign-in share one host", () => {
    const res = proxy(arriving("/oauth/authorize?client_id=x&state=s", "www.todox.dev"));
    expect(location(res)).toBe("https://todox.dev/oauth/authorize?client_id=x&state=s");
  });

  it("moves before ?lang= is stored, or the cookie would land on www", () => {
    const res = proxy(arriving("/?lang=tr", "www.todox.dev"));
    expect(location(res)).toBe("https://todox.dev/?lang=tr");
    expect(res.cookies.get(LANG_COOKIE)).toBeUndefined();
  });

  it("moves the Google and GitHub sign-in start, which sets the state cookie", () => {
    // Reached from an old www tab or a saved link: started there, the state
    // cookie lands on www and the callback on the configured host cannot read it.
    const res = proxy(arriving("/api/auth/github/start?next=%2Faccount", "www.todox.dev"));
    expect(res.status).toBe(308);
    expect(location(res)).toBe("https://todox.dev/api/auth/github/start?next=%2Faccount");
  });

  it.each(["/api/mcp", "/api/oauth/token", "/api/rpc", "/.well-known/oauth-protected-resource/api/mcp"])(
    "leaves %s where the client called it",
    (path) => {
      // Agents were configured with www and keep working there; the metadata
      // must name the host they asked.
      expect(redirected(proxy(arriving(path, "www.todox.dev")))).toBe(false);
    },
  );

  it("leaves a form post alone, so an open page does not lose what it sent", () => {
    expect(redirected(proxy(arriving("/login", "www.todox.dev", "POST")))).toBe(false);
  });

  it("does nothing on the configured host", () => {
    expect(redirected(proxy(arriving("/login", "todox.dev")))).toBe(false);
  });

  it("never sends a visitor to a host the header made up", () => {
    // The header is the client's to write; only the configured twin counts.
    expect(redirected(proxy(arriving("/login", "evil.example")))).toBe(false);
    expect(redirected(proxy(arriving("/login", "10.0.0.5:3000")))).toBe(false);
  });

  it("works the other way round when www is the configured host", () => {
    vi.stubEnv("TODOX_PUBLIC_URL", "https://www.todox.dev");
    expect(location(proxy(arriving("/about", "todox.dev")))).toBe("https://www.todox.dev/about");
  });
});

/**
 * Scanners post `Next-Action: x` about twenty times an hour, and Next answers
 * each with a stack trace outside the JSON log. The real ids are 42 hex
 * characters; anything else is refused here, and a real one must still pass.
 */
describe("a Next-Action header", () => {
  it("refuses one no build could have issued", () => {
    const res = proxy(request("/", {}, { "next-action": "x" }));
    expect(res.status).toBe(400);
  });

  it("refuses one of the right length that is not hex", () => {
    const res = proxy(request("/", signedIn, { "next-action": "z".repeat(42) }));
    expect(res.status).toBe(400);
  });

  it("lets a real action id through to the gate", () => {
    const id = "403d394e5f7e8ae6c9db5361438c5a30797304fe6c";
    const res = proxy(request("/account", signedIn, { "next-action": id }));
    expect(res.status).toBe(200);
  });

  it("leaves a request without one alone", () => {
    expect(proxy(request("/account", signedIn)).status).toBe(200);
  });
});
