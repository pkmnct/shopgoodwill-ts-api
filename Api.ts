/**
 * Request and response shapes of the buyer API, as seen from the site in 2026,
 * and the pure helpers for them.
 */

/** The body of `Search/ItemListing`. The site sends every field, mostly as strings. */
export interface ShopgoodwillSearchQuery {
  isSize: boolean;
  isWeddingCatagory: string;
  isMultipleCategoryIds: boolean;
  isFromHeaderMenuTab: boolean;
  isFromHomePage: boolean;
  layout: string;
  /** Matched against titles by substring. Quotes make the API answer 403. */
  searchText: string;
  selectedGroup: string;
  /** Comma-joined category ids. */
  selectedCategoryIds: string;
  /** Comma-joined seller ids. */
  selectedSellerIds: string;
  lowPrice: string;
  highPrice: string;
  searchBuyNowOnly: string;
  searchPickupOnly: string;
  searchNoPickupOnly: string;
  searchOneCentShippingOnly: string;
  searchDescriptions: string;
  searchClosedAuctions: string;
  closedAuctionEndingDate: string;
  /** About 90 to 100 days is the most the API returns. */
  closedAuctionDaysBack: string;
  searchCanadaShipping: string;
  searchInternationalShippingOnly: string;
  sortColumn: string;
  page: string;
  /** The API ignores anything but 40. */
  pageSize: string;
  sortDescending: string;
  savedSearchId: number;
  useBuyerPrefs: string;
  searchUSOnlyShipping: string;
  categoryLevelNo: string;
  partNumber: string;
  catIds: string;
  categoryLevel: number;
  categoryId: number;
}

/** The only page size the API honours. */
export const SEARCH_PAGE_SIZE = 40;
/** The most results a search reaches, unless the response says otherwise. */
export const SEARCH_MAX_TOTAL_RECORDS = 10_000;

const mmddyyyy = (date: Date): string =>
  `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;

/** A search for everything, soonest-ending first, with `overrides` applied. */
export function defaultSearchQuery(
  overrides: Partial<ShopgoodwillSearchQuery> = {}
): ShopgoodwillSearchQuery {
  return {
    isSize: false,
    isWeddingCatagory: "false",
    isMultipleCategoryIds: false,
    isFromHeaderMenuTab: false,
    isFromHomePage: false,
    layout: "",
    searchText: "",
    selectedGroup: "",
    selectedCategoryIds: "",
    selectedSellerIds: "",
    lowPrice: "0",
    highPrice: "999999",
    searchBuyNowOnly: "",
    searchPickupOnly: "false",
    searchNoPickupOnly: "false",
    searchOneCentShippingOnly: "false",
    searchDescriptions: "false",
    searchClosedAuctions: "false",
    closedAuctionEndingDate: mmddyyyy(new Date()),
    closedAuctionDaysBack: "7",
    searchCanadaShipping: "false",
    searchInternationalShippingOnly: "false",
    sortColumn: "1",
    page: "1",
    pageSize: String(SEARCH_PAGE_SIZE),
    sortDescending: "false",
    savedSearchId: 0,
    useBuyerPrefs: "true",
    searchUSOnlyShipping: "false",
    categoryLevelNo: "1",
    partNumber: "",
    catIds: "",
    categoryLevel: 1,
    categoryId: 0,
    ...overrides,
  };
}

export interface ShopgoodwillSearchItem {
  itemId: number;
  categoryId: number;
  categoryName: string;
  title: string;
  description: string | null;
  currentPrice: number;
  numBids: number;
  minimumBid: number;
  /** Pacific wall clock with no offset: see `shopgoodwillTimeToDate`. */
  startTime: string;
  endTime: string;
  buyNowPrice: number;
  /** May use backslashes. */
  imageURL: string;
  sellerId: number;
  itemQuantity: number;
  catFullName: string;
  catLevelNum: number;
  listingType: number;
  isStock: boolean;
  views: number;
}

export interface ShopgoodwillCategoryNode {
  categoryId: number;
  name: string | null;
  children?: ShopgoodwillCategoryNode[];
}

export interface ShopgoodwillSearchResponse {
  searchResults: {
    items: ShopgoodwillSearchItem[];
    itemCount: number;
  };
  maxTotalRecords?: number;
  /** The static category tree. An error answer has null here. */
  categoryListModel?: { categoryModel: ShopgoodwillCategoryNode[] } | null;
}

export interface ShopgoodwillSeller {
  sellerId: number;
  searchFilterName: string;
  searchFilterNameLong: string;
  pickupCity: string;
}

export interface ShopgoodwillBidRow {
  bidderName: string;
  bidAmount: number;
  itemPrice: number;
  highBidderName: string;
  bidTime: string;
  retracted: boolean;
  quantity: number;
}

export interface ShopgoodwillItemDetail {
  itemId: number;
  title: string;
  description: string;
  keyWords?: string;
  imageServer: string;
  imageUrlString: string;
  thumbnailUrlString?: string;
  currentPrice: number;
  endTime: string;
  startTime: string;
  sellerId: number;
  sellerCompanyName: string;
  pickupCity?: string;
  pickupState?: string;
  category?: string;
  subcategory?: string;
  /** The server's clock when it built this answer. */
  serverTime?: string;
  minimumBid?: number;
  bidHistory: {
    auctionClosed: boolean;
    itemCurrentPrice: number;
    bidComplete: ShopgoodwillBidRow[];
    bidSummary: unknown[];
  };
}

export interface ShopgoodwillBidModal {
  itemId: number;
  title: string;
  currentPrice: number;
  minimumBid: number;
  endTime: string;
  sellerId: number;
  pickupOnly: boolean;
  listingType: number;
}

/**
 * Row of `Auctions/GetClosedAuctions` `data.auctionItems`. The fields are the
 * ones the site's own account page reads; no answer with rows has been
 * captured, so treat all but the id as optional.
 */
export interface ShopgoodwillClosedAuction {
  itemId: number;
  title?: string;
  sellerCompanyName?: string;
  currentPrice?: number;
  maxBidAmount?: number;
  numBids?: number;
  endTime?: string;
  /** The site shows "Auction won" when this is 1. */
  quantityWon?: number;
}

export interface ShopgoodwillBid {
  itemId: number;
  sellerId: number;
  amount: number;
  quantity?: number;
  /** One per intent to bid: the server replays rather than re-places a key it has seen. */
  idempotencyKey: string;
}

export interface ShopgoodwillBidResult {
  success: boolean;
  highBidder?: boolean;
  message?: string;
  currentPrice?: number;
  /** The server had already seen this idempotency key. */
  replayed?: boolean;
}

/**
 * `ItemBid/PlaceBid` answers either JSON (`{result:-3,status:false}` once
 * closed) or an HTML fragment saying whether you are the high bidder or were
 * outbid. An outbid bid went in but does not lead, so it is not a success.
 */
export function parseBidResponse(text: string): ShopgoodwillBidResult {
  let json: Record<string, unknown> = {};
  try {
    json = (JSON.parse(text) as Record<string, unknown> | null) ?? {};
  } catch {
    /* HTML fragment */
  }
  const plain = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (json["result"] === -3) return { success: false, message: "Auction closed" };
  if (json["status"] === false) {
    return {
      success: false,
      message: (json["message"] as string) ?? (plain.slice(0, 500) || "Bid rejected"),
    };
  }

  let highBidder: boolean | undefined;
  if (/outbid|not the high(est)? bidder|higher (max(imum)? )?bid/i.test(plain)) highBidder = false;
  else if (/high(est)? bidder/i.test(plain)) highBidder = true;
  return {
    success: highBidder !== false,
    highBidder,
    message: (json["message"] as string | undefined) ?? (plain.slice(0, 500) || undefined),
    currentPrice: json["currentPrice"] as number | undefined,
  };
}
