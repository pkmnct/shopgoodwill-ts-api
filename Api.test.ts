import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import {
  defaultSearchQuery,
  parseBidResponse,
  Shopgoodwill,
  ShopgoodwillAuthError,
  ShopgoodwillError,
  ShopgoodwillLoginError,
  ShopgoodwillSearchError,
  shopgoodwillTimePrecisionMs,
  ShopgoodwillUnavailableError,
  type ShopgoodwillOptions,
  type ShopgoodwillSession,
} from "./index.js";

// The endpoints beyond login and favorites, and `autoRenew`. Nothing here
// reaches Shopgoodwill: fetch is replaced, and the tokens are made up.

const fixture = (name: string) => readFileSync(`fixtures/${name}`, "utf8");

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const fake = (handler: (call: Call) => Response): Call[] => {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init.method ?? "GET",
      path: url.pathname.replace(/^\/api/, "") + url.search,
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const ok = (data: unknown = []) => json({ message: "Ok", status: true, data });

const DAY = 86_400_000;
const jwt = (ms: number) =>
  `x.${Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + ms) / 1000) })).toString("base64url")}.y`;

const signedIn = (options: ShopgoodwillOptions = {}, token = jwt(30 * DAY)) =>
  new Shopgoodwill({ accessToken: token }, { autoRenew: true, ...options });

/** A saved session as `loadSession` gives it. */
const saved = (accessDays: number, refreshDays = 20): ShopgoodwillSession => ({
  accessToken: jwt(accessDays * DAY),
  refreshToken: "r1",
  refreshTokenExpiresAt: new Date(Date.now() + refreshDays * DAY).toISOString(),
});

describe("search and listings", () => {
  it("sends a whole search body and no token", async () => {
    const calls = fake(() => new Response(fixture("item-listing.json")));
    const response = await signedIn().search({ searchText: "thinkpad", page: "2" });
    assert.equal(response.searchResults.itemCount, 47);
    const sent = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
    assert.deepEqual(sent, { ...defaultSearchQuery(), searchText: "thinkpad", page: "2" });
    assert.equal(calls[0]!.headers["Authorization"], undefined);
  });

  it("takes quotes off the ends of the search text, which the site refuses", async () => {
    const calls = fake(() => new Response(fixture("item-listing.json")));
    const api = new Shopgoodwill({});
    for (const searchText of ['"desk lamp"', " 'desk lamp' ", "“desk lamp”", "`desk lamp’"]) {
      await api.search({ searchText });
    }
    await api.search({ searchText: `men's 12" lamp "brass"` });
    assert.deepEqual(
      calls.map((c) => (JSON.parse(c.body!) as { searchText: string }).searchText),
      ["desk lamp", "desk lamp", "desk lamp", "desk lamp", `men's 12" lamp "brass`]
    );
  });

  it("is an error when the answer is an error body", async () => {
    fake(() => json({ categoryListModel: null, searchResults: { items: [], itemCount: 0 } }));
    await assert.rejects(new Shopgoodwill({}).search(), ShopgoodwillSearchError);
  });

  it("reads sellers and one listing", async () => {
    const calls = fake((c) => (c.path.includes("GetActiveLocation") ? json([{ sellerId: 18 }]) : json({ itemId: 7 })));
    const api = new Shopgoodwill({});
    assert.equal((await api.get_active_sellers())[0]!.sellerId, 18);
    assert.equal((await api.get_item_detail("7")).itemId, 7);
    assert.equal(calls[1]!.path, "/ItemDetail/GetItemDetailModelByItemId/7");
  });

  it("reads the server time as Pacific", async () => {
    fake(() => ok("11/15/2026 15:41:03"));
    assert.equal((await new Shopgoodwill({}).get_current_time()).toISOString(), "2026-11-15T23:41:03.000Z");
    fake(() => ok("soon"));
    await assert.rejects(new Shopgoodwill({}).get_current_time(), /Unexpected GetCurrentTime/);
  });

  it("states how coarse a timestamp is", () => {
    assert.deepEqual(
      ["38", "38.3", "38.06", "38.387", "38.1234567"].map((s) => shopgoodwillTimePrecisionMs(`2026-05-16T02:35:${s}`)),
      [1000, 100, 10, 1, 1]
    );
  });

  it("does not call a 403 on a public request an auth error", async () => {
    fake(() => new Response("blocked", { status: 403 }));
    await assert.rejects(
      signedIn().get_item_detail(1),
      (e: unknown) => e instanceof ShopgoodwillError && !(e instanceof ShopgoodwillAuthError) && e.status === 403
    );
  });

  it("calls a 503 unavailable, with the status", async () => {
    fake(() => new Response("down", { status: 503 }));
    await assert.rejects(
      new Shopgoodwill({}).search(),
      (e: unknown) => e instanceof ShopgoodwillUnavailableError && e.status === 503
    );
  });
});

describe("bidding", () => {
  const bid = { itemId: 283426110, sellerId: 26, amount: 12.5, idempotencyKey: "key-1" };

  it("sends the bid and its idempotency key, and reports a replay", async () => {
    const calls = fake(
      () => new Response("<div>You are the high bidder</div>", { headers: { "Idempotent-Replayed": "true" } })
    );
    const result = await signedIn().place_bid(bid);
    assert.equal(result.success, true);
    assert.equal(result.replayed, true);
    assert.equal(calls[0]!.headers["Idempotency-Key"], "key-1");
    assert.deepEqual(JSON.parse(calls[0]!.body!), { itemId: 283426110, bidAmount: "12.50", sellerId: 26, quantity: 1 });
  });

  it("retries a refused token once with the same key", async () => {
    const fresh = jwt(31 * DAY);
    const calls = fake((c) => {
      if (c.path === "/SignIn/RefreshToken") return json({ accessToken: fresh });
      return c.headers["Authorization"] === `Bearer ${fresh}`
        ? new Response("You are the high bidder")
        : new Response("", { status: 401 });
    });
    const api = new Shopgoodwill({ session: saved(20) }, { autoRenew: true });
    assert.equal((await api.place_bid(bid)).success, true);
    const bids = calls.filter((c) => c.path === "/ItemBid/PlaceBid");
    assert.deepEqual(bids.map((c) => c.headers["Idempotency-Key"]), ["key-1", "key-1"]);
  });

  it("does not retry or renew without autoRenew", async () => {
    const calls = fake(() => new Response("", { status: 401 }));
    const api = new Shopgoodwill({ accessToken: jwt(DAY), encryptedUsername: "u", encryptedPassword: "p" });
    await assert.rejects(api.place_bid(bid), ShopgoodwillAuthError);
    assert.equal(calls.length, 1);
  });

  it("reads outbid, closed and unknown replies", () => {
    assert.equal(parseBidResponse("<b>You have been outbid.</b>").success, false);
    assert.equal(parseBidResponse("<b>You are not the high bidder</b>").highBidder, false);
    assert.equal(parseBidResponse('{"result":-3,"status":false}').message, "Auction closed");
    assert.equal(parseBidResponse("<b>Bid received</b>").highBidder, undefined);
    assert.equal(parseBidResponse("null").success, true);
  });

  it("reads the bid form, closed auctions, pickups and orders as the site calls them", async () => {
    const calls = fake((c) => {
      if (c.path.startsWith("/Auctions/")) return new Response(fixture("closed-auctions.json"));
      return json({ itemId: 1 });
    });
    const api = signedIn();
    await api.get_bid_modal(1);
    assert.equal((await api.get_closed_auctions(2.3)).length, 2);
    await api.get_pickup_schedules();
    await api.get_open_orders();
    assert.deepEqual(
      calls.map((c) => [c.method, c.path, c.body]),
      [
        ["GET", "/ItemBid/ShowBidModal?itemId=1", undefined],
        ["GET", "/Auctions/GetClosedAuctions?daysBack=3", undefined],
        ["POST", "/PickupScheduling/GetPickupSchedules", undefined],
        ["GET", "/OpenOrders/GetOpenOrders", undefined],
      ]
    );
    assert.ok(calls.every((c) => c.headers["Authorization"]));
  });
});

describe("favorites", () => {
  it("adds, removes and saves a note", async () => {
    const calls = fake(() => ok(null));
    const api = signedIn();
    await api.add_favorite(42);
    await api.remove_favorite(42);
    await api.save_favorite_note(9, "max 5");
    assert.deepEqual(
      calls.map((c) => c.path),
      [
        "/Favorite/AddToFavorite?itemId=42",
        "/Favorite/RemoveItemFromFavoriteList?itemId=42",
        "/Favorite/Save",
      ]
    );
    assert.deepEqual(JSON.parse(calls[2]!.body!), { notes: "max 5", watchlistId: 9 });
    await assert.rejects(api.save_favorite_note(9, "x".repeat(257)), /256/);
  });

  it("gives the site's reason for a refusal", async () => {
    fake(() => json({ message: "Auction closed", status: false, data: null }));
    const api = signedIn();
    await assert.rejects(api.add_favorite(1), /Auction closed/);
    await assert.rejects(api.remove_favorite(1), /Auction closed/);
    await assert.rejects(api.get_favorites(), /Auction closed/);
  });

  it("reads null as none, and fails anything else that is not a list", async () => {
    fake(() => ok(null));
    assert.deepEqual(await signedIn().get_favorites(), []);
    fake(() => ok({ items: [] }));
    await assert.rejects(signedIn().get_favorites(), /not a list/);
  });

  it("renews on isUnauthorized with a 200", async () => {
    let refreshed = false;
    fake((c) => {
      if (c.path === "/SignIn/RefreshToken") {
        refreshed = true;
        return json({ accessToken: jwt(31 * DAY) });
      }
      return json(refreshed ? { status: true, data: [] } : { isUnauthorized: true, data: null });
    });
    assert.deepEqual(await new Shopgoodwill({ session: saved(20) }, { autoRenew: true }).get_favorites(), []);
    assert.equal(refreshed, true);
  });
});

describe("a shared saved session", () => {
  it("is taken up, and dropped after a sign-out elsewhere", async () => {
    fake(() => ok());
    let row: ShopgoodwillSession | null = saved(20);
    const api = new Shopgoodwill({}, { autoRenew: true, loadSession: async () => row });
    await api.get_favorites();
    assert.equal(api.getSession()!.accessToken, row.accessToken);
    row = null;
    await api.reload_session();
    assert.equal(api.getSession(), null);
  });

  it("reports a refused refresh token and does not take it up again", async () => {
    const stored = saved(3, 3);
    const refused: string[] = [];
    const calls = fake((c) => (c.path === "/SignIn/RefreshToken" ? json({ accessToken: null }) : ok()));
    const api = new Shopgoodwill(
      {},
      { autoRenew: true, loadSession: async () => stored, onRefreshRefused: (t) => void refused.push(t) }
    );
    await api.get_favorites();
    await api.reload_session();
    assert.deepEqual(refused, ["r1"]);
    assert.equal(api.can_refresh(), false);
    assert.equal(calls.filter((c) => c.path === "/SignIn/RefreshToken").length, 1);
  });

  it("keeps the refresh token after a 400 from the refresh", async () => {
    const warnings: string[] = [];
    fake((c) => (c.path === "/SignIn/RefreshToken" ? json({}, 400) : ok()));
    const api = new Shopgoodwill({ session: saved(3, 3) }, { autoRenew: true, onWarning: (m) => void warnings.push(m) });
    await api.get_favorites();
    assert.equal(api.can_refresh(), true);
    assert.deepEqual(warnings, ["could not refresh the session yet"]);
  });
});

describe("signing in", () => {
  const tokens = () => json({ accessToken: jwt(30 * DAY) });

  it("sends the user agent and browser asked for", async () => {
    const calls = fake(tokens);
    await new Shopgoodwill({}, { userAgent: "agent/1", browser: "chrome" }).sign_in("jane", "secret");
    assert.equal(calls[0]!.headers["User-Agent"], "agent/1");
    assert.equal((JSON.parse(calls[0]!.body!) as { browser: string }).browser, "chrome");
  });

  it("keeps no password", async () => {
    fake(tokens);
    const api = new Shopgoodwill({});
    await api.sign_in("jane", "hunter2");
    assert.equal(api.has_credentials(), false);
    assert.doesNotMatch(JSON.stringify(api), /hunter2|9GXUuXB6/);
  });

  it("gives Shopgoodwill's reason for a refusal", async () => {
    for (const status of [200, 401]) {
      fake(() => json({ accessToken: null, message: "Invalid username or password." }, status));
      await assert.rejects(
        new Shopgoodwill({}).sign_in("a", "b"),
        (e: unknown) =>
          e instanceof ShopgoodwillLoginError && e.reason === "Invalid username or password." && e.status === status
      );
    }
  });

  it("fails when the session can't be saved, though an automatic login only reports it", async () => {
    fake((c) => (c.path === "/SignIn/Login" ? tokens() : ok()));
    const errors: unknown[] = [];
    const options: ShopgoodwillOptions = {
      autoRenew: true,
      onSessionChange: () => {
        throw new Error("disk full");
      },
      onSessionSaveError: (e) => void errors.push(e),
    };
    await assert.rejects(new Shopgoodwill({}, options).sign_in("a", "b"), /disk full/);
    assert.equal(errors.length, 0);
    await new Shopgoodwill({ encryptedUsername: "u", encryptedPassword: "p" }, options).get_favorites();
    assert.equal(errors.length, 1);
  });

  it("says when the session has ended", async () => {
    fake(() => ok());
    await assert.rejects(new Shopgoodwill({ accessToken: jwt(-DAY) }, { autoRenew: true }).get_favorites(), ShopgoodwillAuthError);
  });
});
