import type { HttpClient } from "./http";

/** 与 GM 后端 /api/v1/server/auction-bot 对应的契约。
 *
 * 字段名必须与游戏服 auctionbot.Policy 的 JSON 完全一致：网关原样透传，
 * 名字对不上不会报错，只会让保存的值落不到游戏服。
 */

export type AuctionBotPolicy = {
  enabled: boolean;

  listingsPerItemMin: number;
  listingsPerItemMax: number;
  categoryTopUpMax: number;
  maxVirtualListings: number;
  listingTTLHours: number;

  salePricePercentMin: number;
  salePricePercentMax: number;

  purchaseDelayMinSeconds: number;
  purchaseDelayMaxSeconds: number;

  dailyBudgetGold: number;
  dailyAccountBudgetGold: number;
  resaleCooldownHours: number;

  rarityFactors: number[];
  rarityFallbackFactor: number;
  generalBaseUnitPrice: number;
  levelStep: number;
  /** 材料商店价溢价百分比：PVF 的 price 是 NPC 回收价，玩家成交价通常高数倍。
   * 0 由服务端补成默认值，-1 表示不采信商店价（全部回落到公式）。 */
  shopPricePercent: number;
  legacyFactor: number;
  holyFactor: number;
  legacyPrefix: string;
  holyPrefix: string;

  revision: number;
};

export type AuctionBotSpecialPrice = {
  itemId: number;
  name?: string;
  unitPrice: number;
};

export type AuctionBotSpecials = {
  prices: AuctionBotSpecialPrice[];
  revision: number;
};

/** 分类树上某个节点的开关。code 与游戏内拍卖行左侧目录一致。
 *
 * null 表示「继承父节点」——不是 false。只在一级大类上开一次，整棵子树都生效；
 * 要单独关某个子类时，才在那个节点上显式设 false。
 */
export type AuctionBotCatalogCategory = {
  code: number;
  sellEnabled: boolean | null;
  buyEnabled: boolean | null;
};

/** 一条单品政策。价格 0 表示这一侧不参与，两侧都 0 就该删掉这条。 */
export type AuctionBotCatalogItem = {
  itemId: number;
  name?: string;
  category: number;
  sellPrice: number;
  buyPrice: number;
  /** 每条挂单放几个。0 或不传 = 未指定，走服务端自动规则
   * （消耗品整组、最多 100 一组；装备 1 件）。 */
  listCount?: number;
  /** 已从假人库里删除。隐藏的条目不会再进候选集，也不会被上架；
   * 条目本身保留，方便「恢复已隐藏」。 */
  hidden?: boolean;
};

export type AuctionBotCatalog = {
  enabled: boolean;
  categories: AuctionBotCatalogCategory[];
  items: AuctionBotCatalogItem[];
  revision: number;
};

/** 列表里的一行。referencePrice 是按现有公式算的参考单价，填价时可以对着改。 */
export type AuctionBotCatalogRow = {
  itemId: number;
  name: string;
  category: number;
  categoryLabel: string;
  grade: number;
  rarity: number;
  minimumLevel: number;
  referencePrice: number;
  sellPrice: number;
  buyPrice: number;
  /** 已填的每条件数，0 = 未指定。 */
  listCount: number;
  /** 该物品的堆叠上限，装备为 1。1 表示「件数」对它没有意义。 */
  stackLimit: number;
  /** `[usable job]` 里声明的职业标签（swordman / at gunner …）。
   * 老服务端不返回这个字段，页面就整条职业筛选隐藏。 */
  usableJobs?: string[];
};

/** 左侧分类树的节点。items 是该节点整棵子树的物品数，priced 是子树里已定价的条数。
 * sellInherited / buyInherited 表示开关值来自父节点，前端据此区分「自己设的」和
 * 「继承来的」。 */
export type AuctionBotCatalogStat = {
  code: number;
  parent: number;
  depth: number;
  label: string;
  sellEnabled: boolean;
  buyEnabled: boolean;
  sellInherited: boolean;
  buyInherited: boolean;
  items: number;
  priced: number;
};

export type AuctionBotCatalogPage = {
  category: number;
  total: number;
  offset: number;
  limit: number;
  items: AuctionBotCatalogRow[];
  stats: AuctionBotCatalogStat[];
  /** 服务端是否认识 listCount / stackLimit。老服务端不返回这个字段，
   * 页面就整列隐藏「件数」——否则管理员填完保存，值会被静默丢掉。 */
  supportsListCount?: boolean;
};

export type AuctionBotView = {
  config: AuctionBotPolicy;
  specials: AuctionBotSpecials;
  revision: number;
  specialsRevision: number;
  specialCount: number;

  /** 品类与定价：独立 revision，与上面两份互不覆盖。 */
  catalog: AuctionBotCatalog;
  catalogRevision: number;
  catalogSellItems: number;
  catalogBuyItems: number;

  populating: boolean;
  populateItems: number;
  populateListings: number;
  populateMillis: number;
  populateError: string;
  lastPopulateAt: string;

  virtualListings: number;
  poolItems: number;
  generatedTotal: number;
  evictedTotal: number;
  generation: number;
  pendingTasks: number;

  todayGold: number;
  todayAccounts: number;
  cooldownAccounts: number;
  botPurchases: number;
  botSpend: number;
  virtualSold: number;
  virtualGold: number;

  buyer: string;
  buyerReady: boolean;
};

const BASE = "/api/v1/server/auction-bot";

/** 每条挂单件数的服务端上限（auctionbot.MaxCatalogItemListCount）。填超了服务端会
 * 静默收在上限，这里先夹一次，避免「填 5000、回显 5000、实际 1000」的错觉。 */
export const MAX_LIST_COUNT = 1000;

/** 未指定件数时服务端的自动整组上限，用作输入框提示。 */
export const DEFAULT_LIST_COUNT_CAP = 100;

export async function readAuctionBot(http: HttpClient) {
  const { data } = await http.get<AuctionBotView>(BASE);
  return data;
}

export async function saveAuctionBot(
  http: HttpClient,
  revision: number,
  config: AuctionBotPolicy,
) {
  return http.post<AuctionBotView>(BASE, { revision, config });
}

export async function saveAuctionBotSpecials(
  http: HttpClient,
  revision: number,
  prices: AuctionBotSpecialPrice[],
) {
  return http.post<AuctionBotView>(`${BASE}/specials`, { revision, prices });
}

/** 一页最多要多少条。
 *
 * 游戏服的管理通道对单次响应有体积上限：limit=200 时某些 offset 会整包
 * 501/503 掉（同一 offset 降到 120 就正常）。这里取 120 留出余量，
 * 真正超限时再由 fetchCatalogRange 对半拆。 */
export const CATALOG_MAX_PAGE = 120;

/** 单页取失败时的最小拆分粒度；再小就没意义了，直接抛给调用方。 */
const CATALOG_MIN_SLICE = 30;

/** 品类候选集的读预算。第一次打开时游戏服要按整份 PVF 现算再下钻分类树，
 * 有玩家在线时几十秒是常态；网关对这一条的读超时是 60 秒，这里留一点余量。 */
const CATALOG_READ_TIMEOUT = 90_000;

/** 读「大类 → 物品」候选列表。候选集由服务端按上架链路的同一套判定算，
 * 前端只负责显示和填价，不做二次筛选。 */
export async function readAuctionBotCatalog(
  http: HttpClient,
  query: { category?: number; keyword?: string; offset?: number; limit?: number },
) {
  const params = new URLSearchParams();
  if (query.category) params.set("category", String(query.category));
  if (query.keyword) params.set("keyword", query.keyword);
  params.set("offset", String(query.offset ?? 0));
  params.set("limit", String(query.limit ?? 60));
  const { data } = await http.getSlow<AuctionBotCatalogPage>(
    `${BASE}/catalog?${params.toString()}`,
    CATALOG_READ_TIMEOUT,
  );
  return data;
}

/**
 * 取 [offset, offset+limit) 这一段，失败就砍半重来。
 *
 * 响应体积随物品名长度浮动，同一个 limit 有的页能过、有的页过不去；
 * 砍半比整批放弃稳，代价只是多几次请求。连续两次半页都为空说明已经到尾部。
 */
async function fetchCatalogRange(
  http: HttpClient,
  query: { category?: number; keyword?: string },
  offset: number,
  limit: number,
  out: AuctionBotCatalogRow[],
): Promise<number> {
  try {
    const page = await readAuctionBotCatalog(http, { ...query, offset, limit });
    out.push(...page.items);
    return page.items.length;
  } catch (error) {
    if (limit <= CATALOG_MIN_SLICE) throw error;
    const half = Math.max(CATALOG_MIN_SLICE, Math.floor(limit / 2));
    const head = await fetchCatalogRange(http, query, offset, half, out);
    if (head === 0) return 0;
    const tail = await fetchCatalogRange(http, query, offset + head, half, out);
    return head + tail;
  }
}

/**
 * 把一个分类的结果集整份取回来。
 *
 * 服务端不支持按稀有度过滤（查询条件只有 category/keyword/offset/limit），
 * 所以想「只看史诗」必须先拿到全量再本地筛。这里按批并发拉取，最后按
 * itemId 归一化顺序，避免并发返回顺序打乱后翻页错位。
 *
 * 只在真的点了稀有度时才走这条路；正常浏览仍然是一次 60 条的分页请求。
 */
export async function readAuctionBotCatalogAll(
  http: HttpClient,
  query: { category?: number; keyword?: string },
  onProgress?: (loaded: number, total: number) => void,
) {
  const first = await readAuctionBotCatalog(http, { ...query, offset: 0, limit: CATALOG_MAX_PAGE });
  const rows = [...first.items];
  const total = first.total;
  onProgress?.(rows.length, total);

  const batch = 5;
  let offset = rows.length;
  while (offset < total) {
    const offsets = Array.from({ length: batch }, (_, index) => offset + index * CATALOG_MAX_PAGE).filter(
      (value) => value < total,
    );
    if (offsets.length === 0) break;
    const chunks = await Promise.all(
      offsets.map((value) => {
        const slice: AuctionBotCatalogRow[] = [];
        return fetchCatalogRange(http, query, value, CATALOG_MAX_PAGE, slice).then(() => slice);
      }),
    );
    let added = 0;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      rows.push(...chunk);
      added += chunk.length;
    }
    onProgress?.(Math.min(rows.length, total), total);
    // 某一批全部为空说明 offset 已经越过尾部，再请求也是空转。
    if (added === 0) break;
    offset += batch * CATALOG_MAX_PAGE;
  }

  rows.sort((left, right) => left.itemId - right.itemId);
  return { ...first, items: rows, offset: 0, limit: rows.length, total };
}

/** 整表保存品类定价。没提交的物品等于「不上架也不收购」。 */
export async function saveAuctionBotCatalog(
  http: HttpClient,
  revision: number,
  catalog: AuctionBotCatalog,
) {
  return http.post<AuctionBotView>(`${BASE}/catalog`, { revision, catalog });
}

/** 显示用的稀有度占位名。资源 rarity 的语义由 PVF 决定，
 * 这里只按下标展示，不替资源定义中文名——传承/圣物走的是名称标记，不是稀有度。 */
export function rarityLabel(index: number) {
  return `稀有度 ${index}`;
}

export function goldText(value: number) {
  if (!Number.isFinite(value)) return "0";
  return value.toLocaleString("zh-CN");
}
