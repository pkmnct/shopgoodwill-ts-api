import { ShopgoodwillFavorite } from "./Favorite.js";
import { createCipheriv } from "node:crypto";
import {
  SHOPGOODWILL_TIMEZONE,
  shopgoodwillTimeToDate,
  wallClockToDate,
} from "./ShopgoodwillTime.js";
import {
  defaultSearchQuery,
  parseBidResponse,
  type ShopgoodwillBid,
  type ShopgoodwillBidModal,
  type ShopgoodwillBidResult,
  type ShopgoodwillClosedAuction,
  type ShopgoodwillItemDetail,
  type ShopgoodwillSearchQuery,
  type ShopgoodwillSearchResponse,
  type ShopgoodwillSeller,
} from "./Api.js";

/**
 * Everything this client throws on purpose about Shopgoodwill itself. Messages
 * never include tokens, credentials or response bodies, apart from the
 * `message` Shopgoodwill itself gives for a refusal.
 */
export class ShopgoodwillError extends Error {
  constructor(
    message: string,
    /** The HTTP status, when there was a response. */
    readonly status?: number,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * Shopgoodwill refused the login (HTTP 400/401/403, or no token) or the
 * session (HTTP 401/403). Call authenticate() again, then check the credentials.
 */
export class ShopgoodwillAuthError extends ShopgoodwillError {}

/**
 * Shopgoodwill could not be reached or is failing (network error, timeout,
 * HTTP 5xx or 429). Says nothing about the credentials: retry later.
 */
export class ShopgoodwillUnavailableError extends ShopgoodwillError {}

/** Shopgoodwill refused a login. */
export class ShopgoodwillLoginError extends ShopgoodwillAuthError {
  constructor(
    message: string,
    status: number,
    /** Why, in Shopgoodwill's words (at most 200 characters), if it said. */
    readonly reason?: string
  ) {
    super(message, status);
    this.name = "ShopgoodwillAuthError";
  }
}

/** Both tokens have run out or been refused, and there are no credentials. */
export class ShopgoodwillSessionEndedError extends ShopgoodwillAuthError {
  override name = "ShopgoodwillAuthError";
}

/**
 * A search was answered 200 with an error body. The site does this now and
 * then, so asking once more is reasonable.
 */
export class ShopgoodwillSearchError extends ShopgoodwillError {
  override name = "ShopgoodwillError";
}

const isUnavailableStatus = (status: number) => status >= 500 || status === 429;

/**
 * The right error class for an unsuccessful response. A 400 means refused
 * credentials only on the login request; anywhere else it is a plain error.
 */
const httpError = (
  message: string,
  status: number,
  isLogin = false
): ShopgoodwillError => {
  const text = `${message}: Shopgoodwill returned HTTP ${status}`;
  if (status === 401 || status === 403 || (isLogin && status === 400)) {
    return new ShopgoodwillAuthError(text, status);
  }
  if (isUnavailableStatus(status)) {
    return new ShopgoodwillUnavailableError(text, status);
  }
  return new ShopgoodwillError(text, status);
};

/** Shopgoodwill's `message` field, when it is worth showing. */
const siteMessage = (body: unknown): string | undefined => {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.trim()
    ? message.trim().slice(0, 200)
    : undefined;
};

export interface AuthInfo {
  userName?: string;
  password?: string;
  accessToken?: string;
  encryptedUsername?: string;
  encryptedPassword?: string;
  /**
   * A session saved from `getSession()` or `onSessionChange`. Its access
   * token is used while it is valid, then its refresh token, and the
   * credentials above (if any) only when both have run out.
   */
  session?: ShopgoodwillSession;
  /** Sent as the site's "Remember me" when logging in. Default false. */
  remember?: boolean;
}

/**
 * Everything needed to carry on without the password, as plain JSON (times
 * are ISO strings), so it can be written to a file as is. Treat it like a
 * password for as long as the refresh token lasts.
 */
export interface ShopgoodwillSession {
  accessToken: string;
  /** From the token's own expiry; absent if it does not carry one. */
  accessTokenExpiresAt?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: string;
  /**
   * The address Shopgoodwill recorded for the refresh token. The site sends it
   * back when refreshing, so this client does too.
   */
  refreshTokenIp?: string;
}

export interface ShopgoodwillOptions {
  /**
   * Called with the new session after every login and refresh, and awaited:
   * save it here. A refresh may replace the refresh token, so a saved copy
   * that is not updated can stop working.
   */
  onSessionChange?: (session: ShopgoodwillSession) => void | Promise<void>;
  /**
   * When given, a failure to save after a login or a refresh goes here instead
   * of failing the call: Shopgoodwill has accepted, and the session works for
   * this client. `sign_in()` still throws, since without the saved session
   * nothing could repeat it.
   */
  onSessionSaveError?: (error: unknown) => void;
  /**
   * The session as it is saved now, so several processes can share one: a new
   * sign-in, a refresh or a sign-out elsewhere is picked up. Return null when
   * there is none (a session that came from here is then dropped), or
   * undefined when it cannot be read.
   */
  loadSession?: () => Promise<ShopgoodwillSession | null | undefined>;
  /** Shopgoodwill refused this refresh token. */
  onRefreshRefused?: (refreshToken: string) => void | Promise<void>;
  /** Something failed that did not stop the call. */
  onWarning?: (message: string, error: unknown) => void;
  /**
   * Make each request look after the session, for a long-running program:
   * no need to call `authenticate()` first; a saved session is looked for
   * every `SESSION_RELOAD_MS`; a token close to its end is refreshed; and a
   * refused one is renewed (refresh, then login) and the request retried once.
   */
  autoRenew?: boolean;
  /**
   * The User-Agent header. The access token records it, so keep it the same
   * for as long as a session lasts.
   */
  userAgent?: string;
  /** The `browser` field of a login. Default "firefox". */
  browser?: string;
}

const LOGIN_KEY = Buffer.from("6696D2E6F042FEC4D6E3F32AD541143B");
const LOGIN_IV = Buffer.from("0000000000000000");
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 6.1; WOW64; rv:12.0) Gecko/20100101 Firefox/12.0";
/** How long the site's access and refresh tokens last. */
const TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

interface SendOptions {
  body?: string;
  headers?: Record<string, string>;
  /** Send the access token, if there is a live one. Default true. */
  auth?: boolean;
  /** Renew a refused token and try once more (with `autoRenew`). Default true. */
  renew?: boolean;
  /** Start of an error message. */
  message?: string;
}

/** The expiry in a JWT's payload, if the token is a JWT that has one. */
export const jwtExpiry = (token: string): Date | undefined => {
  const payload = token.split(".")[1];
  if (!payload) {
    return undefined;
  }
  try {
    const exp = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      exp?: unknown;
    }).exp;
    return typeof exp === "number" && Number.isFinite(exp)
      ? new Date(exp * 1000)
      : undefined;
  } catch {
    return undefined;
  }
};

const validDate = (value: unknown): Date | undefined => {
  if (typeof value !== "string" && !(value instanceof Date)) {
    return undefined;
  }
  const date = shopgoodwillTimeToDate(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

export interface SavedSearch {
  todo?: undefined;
}

export interface ShopgoodwillApiResponse extends Response {
  json: () => Promise<{
    [key: string]: unknown;
  }>;
}

/**
 * A user name or password as the site sends it (`encryptModelValue`):
 * AES-256-CBC with a fixed key and an IV of sixteen "0" characters (not zero
 * bytes), base64, then `encodeURIComponent`. The key is public in the site's
 * own code, so treat the result like the value itself.
 */
export const encryptLoginValue = (value: string): string => {
  const cipher = createCipheriv("aes-256-cbc", LOGIN_KEY, LOGIN_IV);
  return encodeURIComponent(
    cipher.update(value, "utf8", "base64") + cipher.final("base64")
  );
};

export class Shopgoodwill {
  public LOGIN_PAGE_URL = "https://shopgoodwill.com/signin";
  public API_ROOT = "https://buyerapi.shopgoodwill.com/api";
  public ENCRYPTION_INFO = { key: LOGIN_KEY, iv: LOGIN_IV, block_size: 16 };
  public FAVORITES_MAX_NOTE_LENGTH = 256;
  /** Give up on a request to Shopgoodwill after this many milliseconds. */
  public REQUEST_TIMEOUT_MS = 30_000;
  /**
   * A still-valid access token is refreshed once it has less than this long
   * left, so a session in regular use does not run out.
   */
  public REFRESH_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;
  /**
   * The access token is refreshed once more when the refresh token has less
   * than this left. Default: `REFRESH_BEFORE_MS`.
   */
  public LAST_REFRESH_MS?: number;
  /** How long to wait before trying an early refresh again. */
  public EARLY_REFRESH_RETRY_MS = 60 * 60 * 1000;
  /** How often to look for a session saved elsewhere (with `autoRenew`). */
  public SESSION_RELOAD_MS = 5 * 60 * 1000;
  /** Sent as clientIpAddress, as the reference client does. */
  private CLIENT_IP_ADDRESS = "0.0.0.4";

  private auth_info: AuthInfo;
  private options: ShopgoodwillOptions;
  private access_token_expires_at?: Date;
  private refresh_token?: string;
  private refresh_token_expires_at?: Date;
  private refresh_token_ip?: string;
  /** A refresh token Shopgoodwill refused: never taken up again from `loadSession`. */
  private refused_refresh_token?: string;
  private from_store = false;
  private last_reload = 0;
  private last_early_refresh?: number;
  private pending_authenticate?: Promise<void>;
  private pending_login?: Promise<void>;
  private pending_refresh?: Promise<void>;

  /**
   * Stores the credentials only. Call `authenticate()` and await it before
   * using endpoints that need a login (or pass `autoRenew`).
   */
  constructor(auth_info: AuthInfo, options: ShopgoodwillOptions = {}) {
    // A copy: tokens are written to it, and must not leak into the caller's object
    this.auth_info = { ...auth_info };
    this.options = options;
    const session = auth_info.session;
    if (session) {
      this.auth_info.accessToken ??= session.accessToken;
      this.take_refresh_token(session);
    }
    if (this.auth_info.accessToken) {
      this.access_token_expires_at =
        (this.auth_info.accessToken === session?.accessToken
          ? validDate(session.accessTokenExpiresAt)
          : undefined) ?? jwtExpiry(this.auth_info.accessToken);
    }
  }

  // ── Session ──────────────────────────────────────────────────────────

  /**
   * The current session, to save and pass back as `session` later, or null
   * before the first successful `authenticate()` (or `session` given).
   */
  public getSession = (): ShopgoodwillSession | null => {
    const accessToken = this.auth_info.accessToken;
    if (!accessToken) {
      return null;
    }
    const session: ShopgoodwillSession = { accessToken };
    if (this.access_token_expires_at) {
      session.accessTokenExpiresAt = this.access_token_expires_at.toISOString();
    }
    if (this.refresh_token) {
      session.refreshToken = this.refresh_token;
      if (this.refresh_token_expires_at) {
        session.refreshTokenExpiresAt = this.refresh_token_expires_at.toISOString();
      }
      if (this.refresh_token_ip) {
        session.refreshTokenIp = this.refresh_token_ip;
      }
    }
    return session;
  };

  /** Use this access token from now on. */
  public set_access_token = (token: string): void => {
    this.auth_info.accessToken = token;
    this.access_token_expires_at = jwtExpiry(token);
  };

  /** Forget the tokens held by this client. Saved copies are the caller's. */
  public sign_out = (): void => {
    delete this.auth_info.accessToken;
    this.access_token_expires_at = undefined;
    this.take_refresh_token({});
    this.from_store = false;
  };

  /** Whether there is a refresh token that has not passed its expiry. */
  public can_refresh = (): boolean =>
    !!this.refresh_token && !this.expired(this.refresh_token_expires_at);

  public has_credentials = (): boolean => {
    const auth = this.auth_info;
    return !!(
      (auth.encryptedUsername && auth.encryptedPassword) ||
      (auth.userName && auth.password)
    );
  };

  /** Whether a refused or ended token might be replaced without asking the user. */
  public can_renew = (): boolean =>
    this.can_refresh() || this.has_credentials() || !!this.options.loadSession;

  /** Add to or replace the credentials given to the constructor. */
  public set_credentials = (
    credentials: Pick<
      AuthInfo,
      "userName" | "password" | "encryptedUsername" | "encryptedPassword"
    >
  ): void => {
    for (const key of [
      "userName",
      "password",
      "encryptedUsername",
      "encryptedPassword",
    ] as const) {
      if (credentials[key]) {
        this.auth_info[key] = credentials[key];
      }
    }
  };

  /** Take up the session `loadSession` has, if there is one. */
  public reload_session = async (): Promise<void> => {
    if (!this.options.loadSession) {
      return;
    }
    this.last_reload = Date.now();
    let stored: ShopgoodwillSession | null | undefined;
    try {
      stored = await this.options.loadSession();
    } catch (error) {
      this.warn("could not load the saved session", error);
      return;
    }
    if (stored === null) {
      if (this.from_store) {
        this.sign_out();
      }
      return;
    }
    if (!stored?.accessToken) {
      return;
    }
    // Never go back to an older token than the one held (a failed save)
    const held = this.auth_info.accessToken && jwtExpiry(this.auth_info.accessToken);
    const found = jwtExpiry(stored.accessToken);
    if (held && found && found < held) {
      return;
    }
    this.set_access_token(stored.accessToken);
    this.access_token_expires_at =
      validDate(stored.accessTokenExpiresAt) ?? this.access_token_expires_at;
    this.take_refresh_token(stored);
    this.from_store = true;
  };

  private take_refresh_token = (from: Partial<ShopgoodwillSession>): void => {
    const usable = from.refreshToken !== this.refused_refresh_token;
    this.refresh_token = usable ? from.refreshToken : undefined;
    this.refresh_token_expires_at = usable
      ? validDate(from.refreshTokenExpiresAt)
      : undefined;
    this.refresh_token_ip = usable ? from.refreshTokenIp : undefined;
  };

  private warn = (message: string, error: unknown): void => {
    this.options.onWarning?.(message, error);
  };

  private expired = (at: Date | undefined, marginMs = 0): boolean =>
    at !== undefined && Date.now() + marginMs >= at.getTime();

  private live_token = (): string | undefined =>
    this.expired(this.access_token_expires_at)
      ? undefined
      : this.auth_info.accessToken;

  /**
   * Whether to refresh an access token that still works. Measured in November
   * 2026: a refresh gives a new 30-day access token but keeps the same
   * refresh token, which still expires 30 days after the login. So refresh
   * once the access token is close to expiring, and also once more just
   * before the refresh token runs out, which gives the longest-lived access
   * token there can be (about 60 days from the login in all).
   */
  private refresh_is_due = (): boolean => {
    const access = this.access_token_expires_at;
    if (!access || !this.can_refresh()) {
      return false;
    }
    const left = access.getTime() - Date.now();
    if (left <= this.REFRESH_BEFORE_MS) {
      return true;
    }
    const last = this.LAST_REFRESH_MS ?? this.REFRESH_BEFORE_MS;
    // After that last refresh the access token has nearly its whole lifetime
    // left, so this does not repeat on every call
    return (
      this.expired(this.refresh_token_expires_at, last) &&
      left < TOKEN_LIFETIME_MS - last
    );
  };

  /** Pick up a saved session, and refresh a token that ends soon. */
  private keep_session_fresh = async (): Promise<void> => {
    if (
      this.options.loadSession &&
      Date.now() - this.last_reload >= this.SESSION_RELOAD_MS
    ) {
      await this.reload_session();
    }
    if (
      !this.refresh_is_due() ||
      (this.last_early_refresh !== undefined &&
        Date.now() - this.last_early_refresh < this.EARLY_REFRESH_RETRY_MS)
    ) {
      return;
    }
    this.last_early_refresh = Date.now();
    await this.reload_session();
    if (!this.refresh_is_due()) {
      return;
    }
    try {
      await this.refresh();
    } catch (error) {
      if (!(error instanceof ShopgoodwillError)) {
        throw error;
      }
      // The token still works, so this is not worth failing over
      if (!(error instanceof ShopgoodwillAuthError)) {
        this.warn("could not refresh the session yet", error);
      }
    }
  };

  /**
   * Reuses the access token while it is valid (refreshing it when it is close
   * to expiring), then tries the refresh token, and logs in with the
   * credentials only when neither works. Calls made while one is already
   * running share it, so parallel callers cause one login, not several.
   *
   * Throws ShopgoodwillAuthError when Shopgoodwill refuses the credentials,
   * or when the session has run out and there are no credentials to log in
   * with (ShopgoodwillSessionEndedError: ask the user to sign in again).
   */
  public authenticate = (): Promise<void> => {
    this.pending_authenticate ??= this.run_authenticate().finally(() => {
      this.pending_authenticate = undefined;
    });
    return this.pending_authenticate;
  };

  private run_authenticate = async (): Promise<void> => {
    // A token whose own expiry has passed is not worth asking about
    if (this.live_token()) {
      await this.keep_session_fresh();
      const token = this.live_token();
      if (token && (await this.access_token_is_valid(token))) {
        return;
      }
    }
    await this.renew(this.auth_info.accessToken);
  };

  /** Replace a token that was refused or has ended. */
  private renew = async (rejected: string | undefined): Promise<void> => {
    const had_session = !!(rejected || this.refresh_token);
    // Another process may have renewed or signed in already
    await this.reload_session();
    const live = this.live_token();
    if (live && live !== rejected) {
      return;
    }
    if (this.can_refresh()) {
      try {
        await this.refresh();
        return;
      } catch (error) {
        // An outage says nothing about the refresh token: keep it for next time
        if (!(error instanceof ShopgoodwillAuthError)) {
          throw error;
        }
      }
    }
    if (this.has_credentials()) {
      await this.login_with_credentials();
    } else if (had_session) {
      throw new ShopgoodwillSessionEndedError(
        "The saved session has expired and there are no credentials to log in with: sign in again"
      );
    } else if (this.options.autoRenew) {
      throw new ShopgoodwillAuthError("Not authenticated and no credentials to log in with");
    } else {
      throw new Error("Invalid auth_info");
    }
  };

  /**
   * Logs in with the credentials held, whether or not the current token still
   * works. Parallel calls share one login.
   */
  public login_with_credentials = (): Promise<void> => {
    this.pending_login ??= this.run_login_with_credentials().finally(() => {
      this.pending_login = undefined;
    });
    return this.pending_login;
  };

  private run_login_with_credentials = async (): Promise<void> => {
    const auth = this.auth_info;
    if (auth.encryptedUsername && auth.encryptedPassword) {
      await this.login(auth.encryptedUsername, auth.encryptedPassword);
    } else if (auth.userName && auth.password) {
      await this.login(
        encryptLoginValue(auth.userName),
        encryptLoginValue(auth.password)
      );
    } else {
      throw new ShopgoodwillAuthError("No Shopgoodwill credentials configured");
    }
  };

  /**
   * Do the login request with values already encrypted the way the site does.
   * Use `sign_in()` for a plain user name and password.
   */
  public login = async (
    username: string,
    password: string
  ): Promise<boolean> => {
    await this.request_login(username, password, false);
    return true;
  };

  /**
   * Log in with a user name and password that are not kept: only the tokens
   * are. Fails if `onSessionChange` does, even with `onSessionSaveError`.
   */
  public sign_in = async (userName: string, password: string): Promise<void> => {
    await this.request_login(
      encryptLoginValue(userName),
      encryptLoginValue(password),
      true
    );
  };

  private request_login = async (
    username: string,
    password: string,
    must_save: boolean
  ): Promise<void> => {
    const res = await this.send("POST", "/SignIn/Login", {
      auth: false,
      body: JSON.stringify({
        browser: this.options.browser ?? "firefox",
        remember: this.auth_info.remember ?? false,
        clientIpAddress: this.CLIENT_IP_ADDRESS,
        appVersion: "00099a1be3bb023ff17d",
        username,
        password,
      }),
    });

    if (!res.ok) {
      if (![400, 401, 403].includes(res.status)) {
        throw httpError("Login failed", res.status, true);
      }
      const reason = siteMessage(await res.json().catch(() => null));
      throw new ShopgoodwillLoginError(
        `Login failed: Shopgoodwill returned HTTP ${res.status}${reason ? `: ${reason}` : ""}`,
        res.status,
        reason
      );
    }

    const body = await this.read_json(res, "Login failed");
    if (typeof body["accessToken"] !== "string" || !body["accessToken"]) {
      const reason = siteMessage(body);
      throw new ShopgoodwillLoginError(
        `Login failed: ${reason ?? "no access token in the response"}`,
        res.status,
        reason
      );
    }
    await this.take_tokens(body, must_save);
  };

  /**
   * Stores the tokens from a login or refresh response, sends the access
   * token from now on, and reports the new session.
   */
  private take_tokens = async (
    body: { [key: string]: unknown },
    must_save: boolean
  ): Promise<void> => {
    this.set_access_token(body["accessToken"] as string);

    // An object ({ token, expires, createdByIp, ... }) as of 2026; a plain
    // string is accepted too. Without one, the old refresh token is dropped:
    // it is not known to be still good.
    const refresh = body["refreshToken"];
    const details =
      typeof refresh === "object" && refresh !== null
        ? (refresh as { [key: string]: unknown })
        : undefined;
    const refreshToken = typeof refresh === "string" ? refresh : details?.["token"];
    const expires = details?.["expires"];
    const ip = details?.["createdByIp"];
    this.refused_refresh_token = undefined;
    this.take_refresh_token(
      typeof refreshToken === "string" && refreshToken
        ? {
            refreshToken,
            // Pacific wall clock with no offset, like every other Shopgoodwill time
            ...(typeof expires === "string" ? { refreshTokenExpiresAt: expires } : {}),
            ...(typeof ip === "string" && ip ? { refreshTokenIp: ip } : {}),
          }
        : {}
    );

    const session = this.getSession();
    if (!session || !this.options.onSessionChange) {
      return;
    }
    try {
      await this.options.onSessionChange(session);
    } catch (error) {
      if (must_save || !this.options.onSessionSaveError) {
        throw error;
      }
      this.options.onSessionSaveError(error);
    }
  };

  /**
   * Swaps the refresh token for a new access token (and, if Shopgoodwill
   * sends one, a new refresh token). Throws ShopgoodwillAuthError when the
   * refresh token is refused; it is then forgotten. Parallel calls share one
   * request.
   */
  public refresh = (): Promise<void> => {
    this.pending_refresh ??= this.run_refresh().finally(() => {
      this.pending_refresh = undefined;
    });
    return this.pending_refresh;
  };

  private run_refresh = async (): Promise<void> => {
    const refreshToken = this.refresh_token;
    if (!refreshToken) {
      throw new ShopgoodwillAuthError("No refresh token to refresh with");
    }
    // The endpoint takes no bearer token, and the old one may have expired
    const res = await this.send("POST", "/SignIn/RefreshToken", {
      auth: false,
      body: JSON.stringify({
        refreshToken,
        clientIpAddress: this.refresh_token_ip ?? this.CLIENT_IP_ADDRESS,
      }),
    });
    if (!res.ok && res.status !== 401 && res.status !== 403) {
      throw httpError("Refresh failed", res.status);
    }
    const body = res.ok ? await this.read_json(res, "Refresh failed") : {};
    // A refused refresh token is also a 200 with accessToken: null
    if (typeof body["accessToken"] !== "string" || !body["accessToken"]) {
      await this.forget_refresh_token(refreshToken);
      throw new ShopgoodwillAuthError(
        "Refresh failed: Shopgoodwill refused the refresh token",
        res.status
      );
    }
    await this.take_tokens(body, false);
  };

  private forget_refresh_token = async (refreshToken: string): Promise<void> => {
    this.refused_refresh_token = refreshToken;
    // Only if a login has not replaced it meanwhile
    if (this.refresh_token === refreshToken) {
      this.take_refresh_token({});
    }
    try {
      await this.options.onRefreshRefused?.(refreshToken);
    } catch (error) {
      this.warn("could not record the refused session", error);
    }
  };

  // ── HTTP ─────────────────────────────────────────────────────────────

  private headers = (): Record<string, string> => ({
    "Content-Type": "application/json",
    Accept: "application/json",
    Origin: "https://shopgoodwill.com",
    "User-Agent": this.options.userAgent ?? DEFAULT_USER_AGENT,
  });

  private request = async (
    path: string,
    options: RequestInit = {}
  ): Promise<ShopgoodwillApiResponse> => {
    // Caller headers are added to the session headers (so Authorization is
    // kept unless the caller deliberately sets it)
    const headers = new Headers(this.headers());
    const token = this.live_token();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    new Headers(options.headers).forEach((value, name) =>
      headers.set(name, value)
    );
    return this.fetch(path, { ...options, headers });
  };

  /** A caller's signal is combined with the timeout instead of replacing it. */
  private fetch = async (
    path: string,
    options: RequestInit
  ): Promise<ShopgoodwillApiResponse> => {
    const timeout = AbortSignal.timeout(this.REQUEST_TIMEOUT_MS);
    try {
      return (await fetch(this.API_ROOT + path, {
        ...options,
        signal: options.signal
          ? AbortSignal.any([timeout, options.signal])
          : timeout,
      })) as ShopgoodwillApiResponse;
    } catch (error) {
      // The caller's own abort is theirs: rethrow it unchanged
      if (options.signal?.aborted) {
        throw error;
      }
      throw new ShopgoodwillUnavailableError(
        timeout.aborted
          ? `Shopgoodwill did not answer within ${this.REQUEST_TIMEOUT_MS} ms`
          : "Could not reach Shopgoodwill",
        undefined,
        { cause: error }
      );
    }
  };

  /**
   * Reads a JSON body. An empty or HTML body (a maintenance or challenge
   * page) becomes a ShopgoodwillError that keeps the HTTP status, and a
   * timeout or dropped connection while reading becomes an unavailable error,
   * instead of a bare SyntaxError or TimeoutError.
   */
  private read_json = async (
    res: ShopgoodwillApiResponse,
    message: string
  ): Promise<{ [key: string]: unknown }> => {
    let body: unknown;
    try {
      body = await res.json();
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") {
        throw error; // the caller's own abort
      }
      if (name === "SyntaxError") {
        throw new ShopgoodwillError(
          `${message}: Shopgoodwill did not answer with JSON`,
          res.status
        );
      }
      throw new ShopgoodwillUnavailableError(
        name === "TimeoutError"
          ? `${message}: Shopgoodwill did not finish answering within ${this.REQUEST_TIMEOUT_MS} ms`
          : `${message}: the connection to Shopgoodwill was lost`,
        res.status,
        { cause: error }
      );
    }
    if (typeof body !== "object" || body === null) {
      throw new ShopgoodwillError(
        `${message}: unexpected response`,
        res.status
      );
    }
    return body as { [key: string]: unknown };
  };

  public get = async (path: string): Promise<ShopgoodwillApiResponse> =>
    this.request(path);

  public post = async (
    path: string,
    options?: RequestInit
  ): Promise<ShopgoodwillApiResponse> =>
    this.request(path, { method: "POST", ...options });

  /** One request with the session headers; the caller checks the status. */
  private send = (
    method: "GET" | "POST",
    path: string,
    options: SendOptions & { token?: string | undefined } = {}
  ): Promise<ShopgoodwillApiResponse> => {
    const headers: Record<string, string> = { ...this.headers(), ...options.headers };
    const token = options.auth === false ? undefined : (options.token ?? this.live_token());
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return this.fetch(path, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
    });
  };

  /** One request, throwing for an unsuccessful status. */
  private attempt = async (
    method: "GET" | "POST",
    path: string,
    options: SendOptions
  ): Promise<ShopgoodwillApiResponse> => {
    const token = options.auth === false ? undefined : this.live_token();
    const res = await this.send(method, path, { ...options, token });
    if (res.ok) {
      return res;
    }
    const message = options.message ?? `${method} ${path} failed`;
    // Without a token, a 401 or 403 says nothing about a session
    if (!token && (res.status === 401 || res.status === 403)) {
      throw new ShopgoodwillError(
        `${message}: Shopgoodwill returned HTTP ${res.status}`,
        res.status
      );
    }
    throw httpError(message, res.status);
  };

  private call = async (
    method: "GET" | "POST",
    path: string,
    options: SendOptions = {}
  ): Promise<ShopgoodwillApiResponse> => {
    if (this.options.autoRenew) {
      await this.keep_session_fresh();
    }
    const used = this.auth_info.accessToken;
    try {
      return await this.attempt(method, path, options);
    } catch (error) {
      // Safe for a bid too: the idempotency key is unchanged
      if (
        error instanceof ShopgoodwillAuthError &&
        this.options.autoRenew &&
        options.renew !== false &&
        this.can_renew()
      ) {
        await this.renew(used);
        return this.attempt(method, path, options);
      }
      throw error;
    }
  };

  /**
   *  Simple function to test an access token by looking at the user's saved searches
   */
  public access_token_is_valid = async (
    access_token: string
  ): Promise<boolean> => {
    const res = await this.send("POST", "/SaveSearches/GetSaveSearches", {
      token: access_token,
      body: "{}",
    });
    if (res.status === 200) {
      return true;
    }
    if (res.status === 401 || res.status === 403) {
      // Expired or revoked: the caller logs in again
      return false;
    }
    throw httpError("Could not check the access token", res.status);
  };

  /** Make sure there is a token for a call that needs one. */
  private authorize = async (): Promise<void> => {
    if (this.options.autoRenew && !this.live_token() && this.can_renew()) {
      await this.renew(this.auth_info.accessToken);
    }
    if (!this.live_token()) {
      throw new ShopgoodwillAuthError(
        this.options.autoRenew
          ? "Not authenticated"
          : "Not authenticated: call and await authenticate() first"
      );
    }
  };

  /**
   * A signed-in call that answers `{ message, status, data }`. Some endpoints
   * answer 200 with `isUnauthorized` instead of a 401.
   */
  private envelope = async (
    method: "GET" | "POST",
    path: string,
    options: SendOptions & { message: string; require_status?: boolean }
  ): Promise<{ data: unknown; status: number }> => {
    await this.authorize();
    let res = await this.call(method, path, options);
    let body = await this.read_json(res, options.message);
    if (body["isUnauthorized"] && this.options.autoRenew && this.can_renew()) {
      await this.renew(this.auth_info.accessToken);
      res = await this.call(method, path, { ...options, renew: false });
      body = await this.read_json(res, options.message);
    }
    if (body["isUnauthorized"]) {
      throw new ShopgoodwillAuthError(`${options.message}: unauthorized`, res.status);
    }
    if (options.require_status && body["status"] === false) {
      throw new ShopgoodwillError(
        `${options.message}: ${siteMessage(body) ?? "refused"}`,
        res.status
      );
    }
    return { data: body["data"], status: res.status };
  };

  /** A call that needs no login. */
  private public_json = async (
    method: "GET" | "POST",
    path: string,
    message: string,
    body?: string
  ): Promise<{ json: unknown; status: number }> => {
    const res = await this.call(method, path, {
      auth: false,
      message,
      ...(body === undefined ? {} : { body }),
    });
    return { json: await this.read_json(res, message), status: res.status };
  };

  /** A call that needs a login and whose answer is returned as it comes. */
  private account_json = async (
    method: "GET" | "POST",
    path: string,
    message: string
  ): Promise<unknown> => {
    await this.authorize();
    return this.read_json(await this.call(method, path, { message }), message);
  };

  // ── Search and listings (no login needed) ────────────────────────────

  /** `Search/ItemListing`; fields left out take `defaultSearchQuery()`'s values. */
  public search = async (
    query: Partial<ShopgoodwillSearchQuery> = {}
  ): Promise<ShopgoodwillSearchResponse> => {
    const body = defaultSearchQuery(query);
    // The site answers 403 to a search text that starts or ends with a quote
    // (seen live 2026-12-22). Quotes inside it are fine and change nothing.
    body.searchText = body.searchText.replace(/^[\s"'`‘’“”]+|[\s"'`‘’“”]+$/g, "");
    const { json, status } = await this.public_json(
      "POST",
      "/Search/ItemListing",
      "Search failed",
      JSON.stringify(body)
    );
    const response = json as ShopgoodwillSearchResponse;
    if (response.categoryListModel === null) {
      throw new ShopgoodwillSearchError(
        "ItemListing returned an error body (categoryListModel null)",
        status
      );
    }
    return response;
  };

  /** The sellers with their pickup cities (the site's "Seller Location" filter). */
  public get_active_sellers = async (): Promise<ShopgoodwillSeller[]> =>
    (await this.public_json("GET", "/Search/GetActiveLocation", "Could not load sellers"))
      .json as ShopgoodwillSeller[];

  /** One listing, with its description, bid history and the server's time. */
  public get_item_detail = async (
    item_id: number | string
  ): Promise<ShopgoodwillItemDetail> =>
    (
      await this.public_json(
        "GET",
        `/ItemDetail/GetItemDetailModelByItemId/${encodeURIComponent(item_id)}`,
        `Could not load item ${item_id}`
      )
    ).json as ShopgoodwillItemDetail;

  /** The server's clock, to the second (`Dashboard/GetCurrentTime`). */
  public get_current_time = async (): Promise<Date> => {
    const { json, status } = await this.public_json(
      "POST",
      "/Dashboard/GetCurrentTime",
      "Could not read the server time"
    );
    const text = (json as { data?: string }).data;
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(text ?? "");
    if (!match) {
      throw new ShopgoodwillError(`Unexpected GetCurrentTime body: ${text}`, status);
    }
    const [, month, day, year, hour, minute, second] = match;
    return wallClockToDate(
      {
        year: Number(year),
        month: Number(month),
        day: Number(day),
        hour: Number(hour),
        minute: Number(minute),
        second: Number(second),
      },
      SHOPGOODWILL_TIMEZONE
    );
  };

  // ── Bidding and orders (login needed) ────────────────────────────────

  public get_bid_modal = async (
    item_id: number | string
  ): Promise<ShopgoodwillBidModal> =>
    (await this.account_json(
      "GET",
      `/ItemBid/ShowBidModal?itemId=${encodeURIComponent(item_id)}`,
      `Could not load the bid form for item ${item_id}`
    )) as ShopgoodwillBidModal;

  /**
   * Places a real bid. Send the same `idempotencyKey` again to retry safely:
   * the server replays its first answer.
   */
  public place_bid = async (bid: ShopgoodwillBid): Promise<ShopgoodwillBidResult> => {
    await this.authorize();
    const res = await this.call("POST", "/ItemBid/PlaceBid", {
      message: `Could not bid on item ${bid.itemId}`,
      body: JSON.stringify({
        itemId: bid.itemId,
        bidAmount: bid.amount.toFixed(2),
        sellerId: bid.sellerId,
        quantity: bid.quantity ?? 1,
      }),
      headers: { "Idempotency-Key": bid.idempotencyKey },
    });
    const replayed = res.headers.get("Idempotent-Replayed") === "true";
    return { ...parseBidResponse(await res.text()), ...(replayed ? { replayed } : {}) };
  };

  /** The user's ended auctions of the last `days_back` days (1 to 180), won or lost. */
  public get_closed_auctions = async (
    days_back: number
  ): Promise<ShopgoodwillClosedAuction[]> => {
    const days = Math.max(1, Math.min(180, Math.ceil(days_back)));
    const { data } = await this.envelope(
      "GET",
      `/Auctions/GetClosedAuctions?daysBack=${days}`,
      { message: "Could not load closed auctions" }
    );
    return (
      (data as { auctionItems?: ShopgoodwillClosedAuction[] } | null | undefined)
        ?.auctionItems ?? []
    );
  };

  /**
   * The user's pickup appointments. The method (a POST with no body) is the
   * site's own; no answer has been captured, so it is returned as is.
   */
  public get_pickup_schedules = async (): Promise<unknown> =>
    this.account_json(
      "POST",
      "/PickupScheduling/GetPickupSchedules",
      "Could not load pickup schedules"
    );

  /** The user's won, not yet collected or shipped orders. Returned as is, as above. */
  public get_open_orders = async (): Promise<unknown> =>
    this.account_json("GET", "/OpenOrders/GetOpenOrders", "Could not load open orders");

  // ── Saved searches and favorites (login needed) ──────────────────────

  public get_saved_searches = async (): Promise<SavedSearch[]> => {
    const message = "Could not load saved searches";
    const { data, status } = await this.envelope(
      "POST",
      "/SaveSearches/GetSaveSearches",
      { message }
    );
    if (!Array.isArray(data)) {
      throw new ShopgoodwillError(`${message}: unexpected response`, status);
    }
    return data as SavedSearch[];
  };

  /**
   * Returns the logged in user's favorites, and all of their (visible) attributes.
   */
  public get_favorites = async (
    favorite_type: "all" | "open" | "closed" = "open"
  ): Promise<ShopgoodwillFavorite[]> => {
    const message = "Could not load favorites";
    const { data, status } = await this.envelope(
      "POST",
      `/Favorite/GetAllFavoriteItemsByType?Type=${favorite_type}`,
      { message, body: JSON.stringify({}), require_status: true }
    );
    // Null is the site's "none". Anything else that is not a list must fail:
    // a caller may read a missing favorite as removed
    if (data === null || data === undefined) {
      return [];
    }
    if (!Array.isArray(data)) {
      throw new ShopgoodwillError(`${message}: the answer is not a list`, status);
    }
    // The API sends Pacific wall-clock strings with no offset; hand callers
    // real instants, which is also what ShopgoodwillFavorite declares. An
    // unreadable time becomes an Invalid Date for the caller to deal with,
    // rather than one bad item failing the whole list.
    return (data as ShopgoodwillFavorite[]).map((favorite) => ({
      ...favorite,
      startTime: shopgoodwillTimeToDate(favorite.startTime),
      endTime: shopgoodwillTimeToDate(favorite.endTime),
    }));
  };

  /** An add or remove: only an explicit `status: false` is a refusal. */
  private favorite_call = async (path: string, message: string): Promise<void> => {
    await this.authorize();
    const res = await this.call("GET", path, { message });
    const text = await res.text();
    let body: { status?: unknown } | null = null;
    try {
      body = JSON.parse(text) as { status?: unknown } | null;
    } catch {
      // Not JSON: the answer's shape was never captured
    }
    if (body?.status === false) {
      throw new ShopgoodwillError(
        `${message}: ${siteMessage(body) ?? "refused"}`,
        res.status
      );
    }
  };

  /**
   *  Given an Item ID, attempt to add it to the logged in user's favorites, optionally with a note.
   */
  public add_favorite = async (
    item_id: number | string,
    note?: string
  ): Promise<void> => {
    await this.favorite_call(
      `/Favorite/AddToFavorite?itemId=${encodeURIComponent(item_id)}`,
      `Could not add item ${item_id} to favorites`
    );
    if (note) {
      await this.add_favorite_note(Number(item_id), note);
    }
  };

  public remove_favorite = async (item_id: number | string): Promise<void> => {
    await this.favorite_call(
      `/Favorite/RemoveItemFromFavoriteList?itemId=${encodeURIComponent(item_id)}`,
      `Could not remove item ${item_id} from favorites`
    );
  };

  /** Set the note on a favorite, by its `watchlistId`. */
  public save_favorite_note = async (
    watchlist_id: number,
    note: string
  ): Promise<void> => {
    if (note.length > this.FAVORITES_MAX_NOTE_LENGTH) {
      throw new ShopgoodwillError(
        `Shopgoodwill favorite notes are limited to ${this.FAVORITES_MAX_NOTE_LENGTH} characters`
      );
    }
    await this.envelope("POST", "/Favorite/Save", {
      message: `Could not save the note on favorite ${watchlist_id}`,
      body: JSON.stringify({ notes: note, watchlistId: watchlist_id }),
    });
  };

  /**
   *  Given an Item ID of an item in the logged in user's favorites, add the requested note to it.
   *  A note that is too long is cut to fit.
   */
  public add_favorite_note = async (
    item_id: number,
    note: string
  ): Promise<void> => {
    const favorite = (await this.get_favorites()).find(
      (item) => item.itemId === item_id
    );
    if (!favorite) {
      throw new ShopgoodwillError(`Item ${item_id} is not in the favorites`);
    }
    await this.save_favorite_note(
      favorite.watchlistId,
      note.substring(0, this.FAVORITES_MAX_NOTE_LENGTH)
    );
  };
}

export default Shopgoodwill;
