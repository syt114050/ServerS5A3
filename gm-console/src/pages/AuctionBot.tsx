import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "../auction-bot.css";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coins,
  LoaderCircle,
  PackageSearch,
  RefreshCw,
  Save,
  Search,
  ShoppingCart,
  TriangleAlert,
  X,
} from "lucide-react";
import { useLive } from "../api/context";
import {
  DEFAULT_LIST_COUNT_CAP,
  MAX_LIST_COUNT,
  goldText,
  readAuctionBot,
  readAuctionBotCatalog,
  readAuctionBotCatalogAll,
  saveAuctionBot,
  saveAuctionBotCatalog,
  saveAuctionBotSpecials,
  type AuctionBotCatalog,
  type AuctionBotCatalogItem,
  type AuctionBotCatalogPage,
  type AuctionBotCatalogRow,
  type AuctionBotCatalogStat,
  type AuctionBotPolicy,
  type AuctionBotSpecialPrice,
  type AuctionBotView,
} from "../api/auction-bot";
import { RARITY_NAMES, rarityName } from "../rarity";
import { CheckBox, Pill, type PageProps } from "../ui";

/**
 * 拍卖行假人市场。
 *
 * 这一页只做三件事：改参数、维护特殊名录、看真实运行状态。
 * 所有数字都来自游戏服回传，页面自己不推算数量、进度或支出。
 */

type NumericKey = {
  [K in keyof AuctionBotPolicy]: AuctionBotPolicy[K] extends number ? K : never;
}[keyof AuctionBotPolicy];

/** 定价系数表的行数。传承/圣物不在这张表里，它们由名称标记单独判定。 */
const AUCTION_BOT_RARITY_ROWS = [0, 1, 2, 3, 4, 5, 6];

/**
 * `[usable job]` 标签 → 中文。
 *
 * 服务端只回 PVF 里的原始标签（`swordman`、`at gunner`），翻译放在页面这一层：
 * 物品查找页展示的是同一批中文名，两处叫法得一致，否则管理员对不上号。
 * 没收录的标签原样显示，不吞掉——将来 PVF 加了新职业，至少能看到它是谁。
 */
const USABLE_JOB_LABELS: Record<string, string> = {
  swordman: "鬼剑士",
  "at swordman": "女鬼剑士",
  "demonic swordman": "黑暗武士",
  fighter: "格斗家",
  "at fighter": "女格斗家",
  gunner: "神枪手",
  "at gunner": "女神枪手",
  mage: "魔法师",
  "at mage": "女魔法师",
  "creator mage": "缔造者",
  priest: "圣职者",
  "at priest": "女圣职者",
  thief: "暗夜使者",
  knight: "守护者",
  "demonic lancer": "魔枪士",
  "gun blader": "枪剑士",
};

/** 职业下拉里「只筛不限职业的物品」的哨兵值，和空串（全部职业）区分开。 */
const JOB_ANY = "__any_job";

function usableJobLabel(tag: string) {
  return USABLE_JOB_LABELS[tag] ?? tag;
}

/** 一行物品的「使用职业」文案；空数组 = PVF 没写职业限制。 */
function usableJobsText(tags?: string[]) {
  const labels = (tags ?? []).map(usableJobLabel).filter(Boolean);
  return labels.length ? labels.join(" / ") : "不限";
}

const GENERATE_FIELDS: { key: NumericKey; label: string; hint?: string }[] = [
  { key: "listingsPerItemMin", label: "每种挂单下限", hint: "1..200" },
  { key: "listingsPerItemMax", label: "每种挂单上限", hint: "≥ 下限" },
  { key: "categoryTopUpMax", label: "分类补货上限", hint: "遗留项，0 = 不补" },
  { key: "maxVirtualListings", label: "虚拟挂单总上限", hint: "全市场容量，必须能装下目录" },
  { key: "listingTTLHours", label: "挂单有效期（小时）", hint: "1..720" },
];

const PRICE_FIELDS: { key: NumericKey; label: string; hint?: string }[] = [
  { key: "shopPricePercent", label: "商店价倍率 %", hint: "材料按 PVF 商店价 × 此倍率，-1 = 不采信" },
  { key: "generalBaseUnitPrice", label: "基础单价", hint: "公式: 基础 × 品级 × 等级倍率" },
  { key: "levelStep", label: "等级步长", hint: "90 级 / 步长 10 = 9 倍" },
  { key: "salePricePercentMin", label: "售价倍率下限 %" },
  { key: "salePricePercentMax", label: "售价倍率上限 %" },
  { key: "legacyFactor", label: "传承系数" },
  { key: "holyFactor", label: "圣物系数" },
  { key: "rarityFallbackFactor", label: "缺省品级系数", hint: "稀有度越界时使用" },
];

const PURCHASE_FIELDS: { key: NumericKey; label: string; hint?: string }[] = [
  { key: "purchaseDelayMinSeconds", label: "收购延迟下限（秒）" },
  { key: "purchaseDelayMaxSeconds", label: "收购延迟上限（秒）" },
  { key: "dailyBudgetGold", label: "全服日预算", hint: "0 = 不限，不是禁止收购" },
  { key: "dailyAccountBudgetGold", label: "单账号日预算", hint: "0 = 不限" },
  { key: "resaleCooldownHours", label: "回售冷却（小时）", hint: "按账号 + 物品" },
];

export function AuctionBotPage({ state, notify }: PageProps) {
  const live = useLive();
  const [saved, setSaved] = useState<AuctionBotView>();
  const [draft, setDraft] = useState<AuctionBotView>();
  const [specials, setSpecials] = useState<AuctionBotSpecialPrice[]>([]);
  const [savedSpecials, setSavedSpecials] = useState<AuctionBotSpecialPrice[]>([]);
  const [entry, setEntry] = useState({ itemId: "", name: "", unitPrice: "" });
  const [busy, setBusy] = useState(false);

  async function load() {
    if (!live) return;
    const data = await readAuctionBot(live.http);
    setSaved(data);
    setDraft(data);
    setSpecials(data.specials?.prices ?? []);
    setSavedSpecials(data.specials?.prices ?? []);
  }

  useEffect(() => {
    if (!live) return;
    void live.guard(load);
    return () => live.cancelScope("auction-bot");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const canWrite = !state.api
    ? true
    : (state.api.features["server.write"] ?? true);
  const config = draft?.config;
  const configDirty = !!saved && !!config && JSON.stringify(pickConfig(saved.config)) !== JSON.stringify(pickConfig(config));
  const specialsDirty = JSON.stringify(normalizeSpecials(savedSpecials)) !== JSON.stringify(normalizeSpecials(specials));

  function setNumber(key: NumericKey, text: string) {
    const parsed = Number(text);
    setDraft((current) =>
      current
        ? {
            ...current,
            config: {
              ...current.config,
              [key]: Number.isFinite(parsed) ? Math.round(parsed) : 0,
            },
          }
        : current,
    );
  }

  function setText(key: "legacyPrefix" | "holyPrefix", value: string) {
    setDraft((current) =>
      current ? { ...current, config: { ...current.config, [key]: value } } : current,
    );
  }

  function setRarityFactor(index: number, text: string) {
    const parsed = Number(text);
    setDraft((current) => {
      if (!current) return current;
      const next = [...(current.config.rarityFactors ?? [])];
      while (next.length < 7) next.push(1);
      next[index] = Number.isFinite(parsed) ? Math.round(parsed) : 0;
      return { ...current, config: { ...current.config, rarityFactors: next } };
    });
  }

  async function commitConfig() {
    if (!live || !config || busy) return;
    setBusy(true);
    try {
      await live.guard(async () => {
        const next = await saveAuctionBot(live.http, config.revision, config);
        setSaved(next);
        setDraft(next);
        setSpecials(next.specials?.prices ?? []);
        setSavedSpecials(next.specials?.prices ?? []);
        notify(next.config.enabled ? "参数已保存，正在后台重建市场" : "参数已保存，市场已关闭并清空虚拟挂单");
      });
    } finally {
      setBusy(false);
    }
  }

  async function commitSpecials() {
    if (!live || !draft || busy) return;
    setBusy(true);
    try {
      await live.guard(async () => {
        const next = await saveAuctionBotSpecials(
          live.http,
          draft.specials?.revision ?? draft.specialsRevision,
          normalizeSpecials(specials),
        );
        setSaved(next);
        setDraft(next);
        setSpecials(next.specials?.prices ?? []);
        setSavedSpecials(next.specials?.prices ?? []);
        notify("特殊名录已保存，市场按新参考价重建");
      });
    } finally {
      setBusy(false);
    }
  }

  function addSpecial() {
    const itemId = Number(entry.itemId);
    const unitPrice = Number(entry.unitPrice);
    if (!Number.isFinite(itemId) || itemId <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
      notify("物品 ID 与单价都必须大于 0");
      return;
    }
    if (specials.some((row) => row.itemId === itemId)) {
      notify("该物品已经在名录里");
      return;
    }
    setSpecials((current) => [
      ...current,
      { itemId: Math.round(itemId), name: entry.name.trim() || undefined, unitPrice: Math.round(unitPrice) },
    ]);
    setEntry({ itemId: "", name: "", unitPrice: "" });
  }

  return (
    <div className="motion-section">
      <div className="activity-overview glass" aria-label="拍卖行假人概览">
        <div>
          <PackageSearch size={19} />
          <span>
            市场状态
            <strong>{config?.enabled ? "已开启" : "已关闭"}</strong>
          </span>
        </div>
        <div>
          <span>
            虚拟挂单<strong>{draft ? goldText(draft.virtualListings) : "—"}</strong>
          </span>
        </div>
        <div>
          <span>
            覆盖物品<strong>{draft ? goldText(draft.poolItems) : "—"}</strong>
          </span>
        </div>
        <div>
          <span>
            待执行收购<strong>{draft ? goldText(draft.pendingTasks) : "—"}</strong>
          </span>
        </div>
        <div>
          <Coins size={17} />
          <span>
            今日支出<strong>{draft ? goldText(draft.todayGold) : "—"}</strong>
          </span>
        </div>
        <div>
          <ShoppingCart size={17} />
          <span>
            今日成交<strong>{draft ? `${goldText(draft.virtualSold)} 件` : "—"}</strong>
          </span>
        </div>
      </div>

      <div className="toolbar activity-toolbar">
        <label className="field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <CheckBox
            label="启用假人市场"
            checked={!!config?.enabled}
            disabled={!canWrite}
            onChange={() =>
              setDraft((current) =>
                current ? { ...current, config: { ...current.config, enabled: !current.config.enabled } } : current,
              )
            }
          />
          <span>启用假人市场（关闭会清空虚拟挂单并停止收购）</span>
        </label>
        <button className="secondary" disabled={busy} onClick={() => void live?.guard(load)}>
          <RefreshCw size={15} />
          刷新
        </button>
        <button className="primary" disabled={!configDirty || busy || !canWrite} onClick={() => void commitConfig()}>
          <Save size={15} />
          保存参数
        </button>
      </div>

      {draft && (
        <div className="glass" style={{ padding: "12px 16px", marginBottom: 12 }}>
          <span className="muted">
            生成进度：
            {draft.populating
              ? `进行中（已扫描 ${goldText(draft.populateItems)} 个物品，暂存 ${goldText(draft.populateListings)} 条）`
              : draft.lastPopulateAt
                ? `上次完成 ${new Date(draft.lastPopulateAt).toLocaleString("zh-CN")}，耗时 ${goldText(draft.populateMillis)} ms`
                : "尚未生成"}
            {" · "}
            累计生成 {goldText(draft.generatedTotal)} 条，淘汰 {goldText(draft.evictedTotal)} 条，代次 {goldText(draft.generation)}
            {draft.populateError ? ` · 上次失败：${draft.populateError}` : ""}
          </span>
        </div>
      )}

      <Section title="生成">
        {config &&
          GENERATE_FIELDS.map((field) => (
            <NumberField
              key={field.key}
              label={field.label}
              hint={field.hint}
              value={config[field.key] as number}
              disabled={!canWrite}
              onChange={(text) => setNumber(field.key, text)}
            />
          ))}
      </Section>

      <Section title="定价">
        {config &&
          PRICE_FIELDS.map((field) => (
            <NumberField
              key={field.key}
              label={field.label}
              hint={field.hint}
              value={config[field.key] as number}
              disabled={!canWrite}
              onChange={(text) => setNumber(field.key, text)}
            />
          ))}
        <label className="field">
          <span>传承名称标记</span>
          <input
            value={config?.legacyPrefix ?? ""}
            disabled={!canWrite}
            style={{ width: 120 }}
            onChange={(event) => setText("legacyPrefix", event.target.value)}
          />
        </label>
        <label className="field">
          <span>圣物名称标记</span>
          <input
            value={config?.holyPrefix ?? ""}
            disabled={!canWrite}
            style={{ width: 120 }}
            onChange={(event) => setText("holyPrefix", event.target.value)}
          />
        </label>
      </Section>

      <div className="table-panel glass" style={{ marginBottom: 12 }}>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>定价稀有度</th>
                <th>rarity</th>
                <th>系数</th>
                <th>90 级参考单价</th>
              </tr>
            </thead>
            <tbody>
              {AUCTION_BOT_RARITY_ROWS.map((_, index) => {
                const factor = config?.rarityFactors?.[index] ?? 1;
                const levelMultiplier = config ? Math.max(1, Math.floor(90 / Math.max(1, config.levelStep))) : 9;
                const reference = config ? Math.round(config.generalBaseUnitPrice * factor * levelMultiplier) : 0;
                return (
                  <tr key={index}>
                    <td>{rarityName(index)}</td>
                    <td className="muted">{index}</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        value={factor}
                        disabled={!canWrite}
                        style={{ width: 110 }}
                        onChange={(event) => setRarityFactor(index, event.target.value)}
                      />
                    </td>
                    <td>{goldText(reference)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ margin: "8px 12px 12px", fontSize: 12 }}>
          这张表只对装备和「没有商店价的材料」生效；有商店价的材料按商店价倍率定价。
        </p>
      </div>

      <Section title="收购与经济保护">
        {config &&
          PURCHASE_FIELDS.map((field) => (
            <NumberField
              key={field.key}
              label={field.label}
              hint={field.hint}
              value={config[field.key] as number}
              disabled={!canWrite}
              onChange={(text) => setNumber(field.key, text)}
            />
          ))}
      </Section>

      {draft && (
        <CatalogPanel
          live={live}
          canWrite={canWrite}
          notify={notify}
          view={draft}
          onSaved={(next) => {
            setSaved(next);
            setDraft(next);
          }}
        />
      )}

      <div className="activity-footnote">
        <TriangleAlert size={15} />
        <span>
          保存参数会按新配置整份重建市场，旧价挂单不会继续流通；关闭市场会清空虚拟挂单并停止收购。
          日预算填 0 表示<b>不设上限</b>，要停止收购请关闭上面的开关。
        </span>
      </div>

      <div className="toolbar activity-toolbar" style={{ marginTop: 16 }}>
        <div className="field" style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <span>特殊名录</span>
          <Pill tone="neutral">{specials.length} / 2000</Pill>
        </div>
        <button className="secondary" disabled={!specialsDirty || busy || !canWrite} onClick={() => void commitSpecials()}>
          <Save size={15} />
          保存名录
        </button>
      </div>

      <div className="table-panel glass">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>物品 ID</th>
                <th>名称提示</th>
                <th>覆盖单价</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {specials.length === 0 && (
                <tr>
                  <td colSpan={4} className="muted">
                    名录为空：所有物品都按公式定价。
                  </td>
                </tr>
              )}
              {specials.map((row) => (
                <tr key={row.itemId}>
                  <td>{row.itemId}</td>
                  <td>{row.name || <span className="muted">—</span>}</td>
                  <td>{goldText(row.unitPrice)}</td>
                  <td>
                    <button
                      className="secondary"
                      disabled={!canWrite}
                      onClick={() => setSpecials((current) => current.filter((item) => item.itemId !== row.itemId))}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
              <tr>
                <td>
                  <input
                    value={entry.itemId}
                    placeholder="物品 ID"
                    disabled={!canWrite}
                    style={{ width: 130 }}
                    onChange={(event) => setEntry((current) => ({ ...current, itemId: event.target.value }))}
                  />
                </td>
                <td>
                  <input
                    value={entry.name}
                    placeholder="名称（仅提示）"
                    disabled={!canWrite}
                    style={{ width: 180 }}
                    onChange={(event) => setEntry((current) => ({ ...current, name: event.target.value }))}
                  />
                </td>
                <td>
                  <input
                    value={entry.unitPrice}
                    placeholder="单价"
                    disabled={!canWrite}
                    style={{ width: 130 }}
                    onChange={(event) => setEntry((current) => ({ ...current, unitPrice: event.target.value }))}
                  />
                </td>
                <td>
                  <button className="secondary" disabled={!canWrite} onClick={addSpecial}>
                    添加
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="activity-footnote">
        <span>
          名录按物品 ID 覆盖参考单价，名称只用于辨认，不参与业务判断。保存名录会清空按旧参考价生成的挂单并重建。
          {draft?.buyer
            ? `收购执行者：${draft.buyer}${draft.buyerReady ? "" : "（角色不存在，收购不会成交）"}`
            : "未配置收购执行者环境变量 DNFBRIDGE_AUCTION_BOT_BUYER，收购只记账不出库。"}
        </span>
      </div>
    </div>
  );
}

/** 品类与定价：分类树根节点代码；旧版游戏服没这个节点，代码里做了兜底。 */
const CATALOG_ROOT = 40119;
/** 服务端分页一页要多少条，也是本地稀有度筛选的翻页步长。 */
const CATALOG_PAGE_SIZE = 60;

function NumberField({
  label,
  hint,
  value,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  disabled?: boolean;
  onChange: (text: string) => void;
}) {
  return (
    <label className="field">
      <span>
        {label}
        {hint ? <em className="muted" style={{ marginLeft: 6, fontStyle: "normal" }}>{hint}</em> : null}
      </span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : 0}
        disabled={disabled}
        style={{ width: 140 }}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

/** 参数比较用：revision 是服务端并发锁，不该算进「有没有改」。 */
function pickConfig(config: AuctionBotPolicy) {
  const copy: Record<string, unknown> = { ...config };
  delete copy.revision;
  return copy;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="glass" style={{ padding: 16, marginBottom: 12 }}>
      <div style={{ marginBottom: 10, fontWeight: 600 }}>{title}</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>{children}</div>
    </div>
  );
}

/** 整表可编辑副本。revision 由服务端管，跟着表单一起提交会让并发校验永远失败。 */
function cloneCatalog(view: AuctionBotCatalog): AuctionBotCatalog {
  const next: AuctionBotCatalog = { ...view };
  delete (next as Partial<AuctionBotCatalog>).revision;
  return next;
}

/** 名录比较用：只要这三项，顺序也归一化，免得排序不同被当成「有改动」。 */
function normalizeSpecials(list: AuctionBotSpecialPrice[]): AuctionBotSpecialPrice[] {
  return [...list]
    .map((row) => ({ itemId: row.itemId, name: row.name ?? "", unitPrice: row.unitPrice }))
    .sort((left, right) => left.itemId - right.itemId);
}

/** 三态开关的样式：继承态用虚线圈区分，不能和「关闭」混成一种。 */
function triClass(value: boolean, inherited: boolean) {
  return inherited ? "catalog-tri inherit" : value ? "catalog-tri on" : "catalog-tri off";
}

/** 三态开关的 tooltip：把「继承下来的有效值」和「自己设的值」讲清楚。 */
function triTitle(value: boolean, inherited: boolean, action: string) {
  return inherited
    ? `未单独设置，继承上一级（当前${value ? "允许" : "禁止"}${action}）；点击改为「允许」`
    : value
      ? `已单独设置：允许${action}；点击改为「禁止」`
      : `已单独设置：禁止${action}；点击恢复继承`;
}

/** 从根到该节点的标签路径，用于表格上方的定位提示。 */
function categoryPath(code: number, map: Map<number, AuctionBotCatalogStat>) {
  const parts: string[] = [];
  for (let current = code; current !== 0; ) {
    const row = map.get(current);
    if (!row) break;
    parts.unshift(row.label);
    current = row.parent;
  }
  return parts.join(" / ");
}

/**
 * 物品名体检：返回不合格的原因，合格返回空串。
 *
 * 本 PVF 里有三千多条物品在字符串表里根本没做名称——要么是空串，要么直接把
 * 键名 `name_745` 当名字用，还有一批设计图模板没转义（`魔法暴击 +3%%`）。
 * 这些条目上架后在拍卖行里就是空行或看不懂的单词，玩家搜到只会以为是服坏了。
 *
 * 判定刻意保守：只认「确定没法正常显示」的三类，正常的中文名（哪怕只有一个字、
 * 或者叫 `CZ75` 这种英文型号）不误伤。
 */
function brokenNameReason(name: string | undefined): string {
  const text = (name ?? "").trim();
  if (!text) return "名称为空";
  if (/^[A-Za-z0-9_]+_\d+$/.test(text)) return "名称是键名";
  if (/%%|%s|%d|\{\d*\}|\$\{/.test(text)) return "名称含未转义占位符";
  return "";
}

/**
 * 稀有度下拉。
 *
 * 原本是一排 8 个胶囊按钮，占满一整行还把筛选栏挤成两行；改成下拉后只占一个控件
 * 的位置，选项里能直接看到每一档的件数、把空档位置灰，还能顺手显示扫描进度。
 *
 * 件数只有把候选集整份读下来才知道（服务端不支持按稀有度查询），所以没读之前
 * 选项不带数字；打开下拉会触发一次预取，读完就补上。
 */
function RaritySelect({
  value,
  counts,
  total,
  scanning,
  scan,
  onChange,
  onOpen,
}: {
  value: number | null;
  counts: Map<number, number> | null;
  /** 全量总件数，没读过是 null。 */
  total: number | null;
  scanning: boolean;
  scan: { loaded: number; total: number } | null;
  onChange: (value: number | null) => void;
  /** 首次打开时预取，好让选项早点带上件数。 */
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const current = value === null ? null : rarityName(value);
  const count = value === null ? total : counts?.get(value) ?? null;

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  function choose(next: number | null) {
    onChange(next);
    setOpen(false);
  }

  return (
    <div className="rarity-select" ref={box}>
      <button
        type="button"
        className={`rarity-select-trigger${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`稀有度：${current ?? "全部品质"}`}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen((state) => !state);
        }}
      >
        <span className="rarity-select-prefix">稀有度</span>
        <span className={`rarity-select-value${current ? ` rarity-${current}` : ""}`}>
          {current ? <i className="rarity-dot" aria-hidden="true" /> : null}
          {current ?? "全部品质"}
        </span>
        {count === null ? null : <em className="rarity-select-total">{goldText(count)}</em>}
        {scanning ? (
          <LoaderCircle size={13} className="is-spinning" />
        ) : (
          <ChevronDown size={14} className="rarity-select-caret" />
        )}
      </button>

      {open ? (
        <div className="rarity-menu" role="listbox" aria-label="稀有度">
          <button type="button" role="option" aria-selected={value === null} onClick={() => choose(null)}>
            <span className="rarity-menu-name">全部品质</span>
            <em>{total === null ? "" : goldText(total)}</em>
          </button>
          {RARITY_NAMES.map((name, index) => {
            const hits = counts?.get(index);
            return (
              <button
                type="button"
                role="option"
                key={name}
                aria-selected={value === index}
                className={`rarity-${name}`}
                // 读完整份候选集就知道这一档有没有货，空的直接禁掉，省得点出空列表。
                disabled={hits === 0}
                onClick={() => choose(index)}
              >
                <i className="rarity-dot" aria-hidden="true" />
                <span className="rarity-menu-name">{name}</span>
                <em>{hits === undefined ? "" : goldText(hits)}</em>
              </button>
            );
          })}
          {scanning ? (
            <p className="rarity-menu-scan">
              {scan
                ? `正在读取候选集 ${goldText(scan.loaded)} / ${goldText(scan.total)}`
                : "正在读取候选集…"}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 品类与定价面板。
 *
 * 左边是拍卖行的一级大类，右边是这一类里「真的能上架」的物品。填了上架价才会
 * 上架，填了收购价才会被扫拍，两个都没填就等于这件东西不参与——这就是「没有
 * 选择的就不上架」。
 *
 * 候选集由服务端按上架链路的同一套判定算出来，页面不做二次筛选：这里能看到的
 * 就是勾了真的会出现的东西。
 */
export function CatalogPanel({
  live,
  canWrite,
  notify,
  view,
  onSaved,
}: {
  live?: ReturnType<typeof useLive>;
  canWrite: boolean;
  notify: (message: string) => void;
  view: AuctionBotView;
  onSaved: (next: AuctionBotView) => void;
}) {
  const [catalog, setCatalog] = useState<AuctionBotCatalog>(() => cloneCatalog(view.catalog));
  const [dirty, setDirty] = useState(false);
  const [category, setCategory] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set([CATALOG_ROOT]));
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<AuctionBotCatalogPage>();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulk, setBulk] = useState({ sellPrice: "", buyPrice: "", listCount: "" });
  /** 品类树的关键词过滤。空串表示不过滤。 */
  const [catQuery, setCatQuery] = useState("");
  /** 稀有度筛选：null = 全部。选了具体档位才走「拉全量再本地筛」。 */
  const [rarity, setRarity] = useState<number | null>(null);
  /** 使用职业筛选：空串 = 全部职业，JOB_ANY = 只筛不限职业，其余为 PVF 原始标签。 */
  const [job, setJob] = useState("");
  /** 装备等级区间；0 表示这一端不限。 */
  const [levelMin, setLevelMin] = useState(0);
  const [levelMax, setLevelMax] = useState(0);
  /** 全量结果 + 它对应的查询键。换分类/换关键词后旧数据不可复用。 */
  const [full, setFull] = useState<{ key: string; rows: AuctionBotCatalogRow[] } | null>(null);
  const [scan, setScan] = useState<{ loaded: number; total: number } | null>(null);
  /** 手动刷新时自增，用来强行重跑「拉全量」那个 effect。 */
  const [reloadTick, setReloadTick] = useState(0);
  /** 已经发起过预取的查询键：只在打开下拉的那一次拉，换分类不跟着重拉。 */
  const [prefetchKey, setPrefetchKey] = useState("");
  const [scanError, setScanError] = useState(false);
  /**
   * 「已下架」面板：候选集不返回隐藏条目，所以下架之后行就从列表里消失了，
   * 必须有一个只看隐藏条目的视图，否则下架等于单向操作——想恢复只能全量恢复。
   */
  const [offShelfOpen, setOffShelfOpen] = useState(false);
  const [offShelfQuery, setOffShelfQuery] = useState("");
  const [offShelfOffset, setOffShelfOffset] = useState(0);
  /** 窄屏下分类树是否展开（桌面端由 CSS 忽略这个状态）。 */
  const [sideOpen, setSideOpen] = useState(false);
  /** 正在拉取的查询键，防止预取和选档位撞在一起重复拉一遍。 */
  const pulling = useRef("");

  useEffect(() => {
    setCatalog(cloneCatalog(view.catalog));
    setDirty(false);
    setSelected(new Set());
  }, [view.catalogRevision]);

  const priceOf = useMemo(() => {
    const map = new Map<number, AuctionBotCatalogItem>();
    for (const item of catalog.items) map.set(item.itemId, item);
    return map;
  }, [catalog.items]);

  // 整表可能上万条，每次按键都两遍 filter 会明显卡顿，这里按 items 引用缓存。
  // 隐藏的条目不算「上架中」：它们已经不在库里了，留着会让人以为删了没生效。
  const { sellCount, buyCount, hiddenCount } = useMemo(() => {
    let sell = 0;
    let buy = 0;
    let hidden = 0;
    for (const item of catalog.items) {
      if (item.hidden) {
        hidden++;
        continue;
      }
      if (item.sellPrice > 0) sell++;
      if (item.buyPrice > 0) buy++;
    }
    return { sellCount: sell, buyCount: buy, hiddenCount: hidden };
  }, [catalog.items]);

  /** 已删除（隐藏）的物品 ID：保存前就要把行标灰，否则看起来像没删。 */
  const hiddenIds = useMemo(() => {
    const ids = new Set<number>();
    for (const item of catalog.items) if (item.hidden) ids.add(item.itemId);
    return ids;
  }, [catalog.items]);

  /** 「已下架」面板的数据源：候选集里没有它们，只能从定价表里取。 */
  const offShelfRows = useMemo(() => {
    const query = offShelfQuery.trim().toLowerCase();
    const rows = catalog.items.filter((item) => item.hidden);
    if (!query) return rows;
    return rows.filter(
      (item) =>
        String(item.itemId).includes(query) || (item.name ?? "").toLowerCase().includes(query),
    );
  }, [catalog.items, offShelfQuery]);

  const OFF_SHELF_PAGE_SIZE = 60;
  const offShelfPage = offShelfRows.slice(offShelfOffset, offShelfOffset + OFF_SHELF_PAGE_SIZE);

  // 分类树：stats 已经是树序（父在子前），按 parent 分组即可递归渲染。
  const statsByCode = useMemo(() => {
    const map = new Map<number, AuctionBotCatalogStat>();
    for (const row of page?.stats ?? []) map.set(row.code, row);
    return map;
  }, [page?.stats]);

  const childrenOf = useMemo(() => {
    const map = new Map<number, AuctionBotCatalogStat[]>();
    for (const row of page?.stats ?? []) {
      const list = map.get(row.parent) ?? [];
      list.push(row);
      map.set(row.parent, list);
    }
    return map;
  }, [page?.stats]);

  // 根节点的 items 就是整棵树的总数；逐个节点相加会把子树重复计好几遍。
  // 旧版游戏服只返回 9 个一级大类、没有根节点，这时退回平铺求和。
  const hasTree = statsByCode.has(CATALOG_ROOT);
  const totalItems = hasTree
    ? statsByCode.get(CATALOG_ROOT)?.items ?? 0
    : (page?.stats ?? []).reduce((sum, row) => sum + row.items, 0);

  /** 品类树搜索：命中节点的整条祖先链都要保留，否则树会断层。 */
  const visibleCodes = useMemo(() => {
    const query = catQuery.trim().toLowerCase();
    if (!query) return null;
    const keep = new Set<number>();
    for (const row of page?.stats ?? []) {
      if (!row.label.toLowerCase().includes(query)) continue;
      for (let code = row.code; code !== 0; ) {
        if (keep.has(code)) break;
        keep.add(code);
        const parent = statsByCode.get(code)?.parent;
        if (!parent) break;
        code = parent;
      }
    }
    return keep;
  }, [catQuery, page?.stats, statsByCode]);

  /** 当前查询的身份。分类或关键词一变，之前拉的全量数据就作废。 */
  const queryKey = `${category}|${search}`;
  const fullRows = full && full.key === queryKey ? full.rows : null;

  /** 稀有度分布：只有拉过全量才知道，未拉时返回 null，菜单里就不显示数字。 */
  const rarityCounts = useMemo(() => {
    if (!fullRows) return null;
    const counts = new Map<number, number>();
    for (const row of fullRows) counts.set(row.rarity, (counts.get(row.rarity) ?? 0) + 1);
    return counts;
  }, [fullRows]);

  /** 职业下拉的选项：取自当前范围里真实出现过的标签，按件数从多到少排。 */
  const jobOptions = useMemo(() => {
    if (!fullRows) return null;
    const counts = new Map<string, number>();
    for (const row of fullRows) {
      for (const tag of row.usableJobs ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts].sort((left, right) => right[1] - left[1]);
  }, [fullRows]);

  /** 客户端筛选是否生效：任一条生效就要把候选集整份读下来本地筛。 */
  const localMode = rarity !== null || job !== "" || levelMin > 0 || levelMax > 0;

  /**
   * 本地筛选：稀有度 / 使用职业 / 装备等级三个条件取交集。
   *
   * 等级只对「有装备等级」的物品生效。消耗品、材料、设计图这些堆叠物没有可比
   * 的装备等级，硬拿 0 去比会把它们整片筛掉；游戏里按等级搜装备时也不会把
   * 材料一起藏起来，这里保持同一套语义。
   */
  function matchesClientFilters(row: AuctionBotCatalogRow) {
    if (rarity !== null && row.rarity !== rarity) return false;
    if (job === JOB_ANY) {
      if ((row.usableJobs ?? []).length > 0) return false;
    } else if (job !== "" && !(row.usableJobs ?? []).includes(job)) {
      return false;
    }
    if (levelMin > 0 || levelMax > 0) {
      if (row.minimumLevel > 0) {
        if (levelMin > 0 && row.minimumLevel < levelMin) return false;
        if (levelMax > 0 && row.minimumLevel > levelMax) return false;
      }
    }
    return true;
  }

  /** 任一筛选生效就用本地筛出来的结果，否则仍然用服务端分页。 */
  const filteredRows = useMemo(
    () => (localMode ? (fullRows ?? []).filter(matchesClientFilters) : null),
    // matchesClientFilters 读的就是这几个状态，列全即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fullRows, localMode, rarity, job, levelMin, levelMax],
  );

  /** 需要全量的两种情形：有客户端筛选，或刚打开过稀有度下拉（预取件数）。 */
  const wantFull = localMode || prefetchKey === queryKey;
  /** 后台正在读候选集：按钮上转圈、表格里显示进度、菜单底部显示扫描到第几件。 */
  const scanning = wantFull && !fullRows;

  // 需要全量时去拉。切分类/关键词后旧数据作废，这里是唯一的重拉入口。
  useEffect(() => {
    if (!wantFull || !live || fullRows) return;
    const key = `${queryKey}|${reloadTick}`;
    if (pulling.current === key) return;
    pulling.current = key;
    let cancelled = false;
    void live.guard(async () => {
      setScan({ loaded: 0, total: page?.total ?? 0 });
      setScanError(false);
      try {
        const data = await readAuctionBotCatalogAll(
          live.http,
          { category, keyword: search },
          (loaded, total) => {
            if (!cancelled) setScan({ loaded, total });
          },
        );
        if (cancelled) return;
        setFull({ key: queryKey, rows: data.items });
        setScan(null);
      } catch (error) {
        // 失败时别把「正在读取」永远挂在那儿，改成一句可重试的提示。
        if (!cancelled) {
          setScan(null);
          setScanError(true);
        }
        throw error;
      } finally {
        pulling.current = "";
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, queryKey, wantFull, reloadTick]);

  async function loadPage(nextCategory: number, nextKeyword: string, nextOffset: number) {
    if (!live) return;
    await live.guard(async () => {
      const data = await readAuctionBotCatalog(live.http, {
        category: nextCategory,
        keyword: nextKeyword,
        offset: nextOffset,
        limit: CATALOG_PAGE_SIZE,
      });
      setPage(data);
    });
  }

  useEffect(() => {
    // 本地筛选模式下 offset 是本地翻页，不该再打服务端；切回「全部」时再按当前 offset 拉一次。
    if (localMode) return;
    void loadPage(category, search, offset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, category, search, offset, localMode]);

  function setPrice(itemId: number, side: "sellPrice" | "buyPrice", text: string) {
    if (!canWrite) return;
    const value = Math.max(0, Math.round(Number(text) || 0));
    // 稀有度模式下表格里的行可能不来自当前分页，两个来源都要查。
    const row =
      page?.items.find((item) => item.itemId === itemId) ??
      fullRows?.find((item) => item.itemId === itemId);
    setCatalog((current) => {
      const items = [...current.items];
      const index = items.findIndex((item) => item.itemId === itemId);
      const base: AuctionBotCatalogItem =
        index >= 0
          ? items[index]
          : {
              itemId,
              name: row?.name,
              category: row?.category ?? category,
              sellPrice: 0,
              buyPrice: 0,
            };
      const next = { ...base, [side]: value };
      if (next.sellPrice <= 0 && next.buyPrice <= 0) {
        if (index >= 0) items.splice(index, 1);
      } else if (index >= 0) {
        items[index] = next;
      } else {
        items.push(next);
      }
      return { ...current, items };
    });
    setDirty(true);
  }

  /**
   * 改「每条件数」。0 = 恢复自动，字段直接删掉，别在表里留一堆 0。
   *
   * 件数挂在单品政策上，而只有填了上架价的物品才会进这张表。所以对还没定价的
   * 物品，填件数时顺手用参考价补一条 —— 否则保存后这件根本不上架，填的件数
   * 看不出任何效果，比没法填更让人困惑。
   */
  function setListCount(row: AuctionBotCatalogRow, text: string) {
    if (!canWrite) return;
    const value = Math.max(0, Math.min(MAX_LIST_COUNT, Math.round(Number(text) || 0)));
    let created = false;
    setCatalog((current) => {
      const items = [...current.items];
      const index = items.findIndex((item) => item.itemId === row.itemId);
      if (index < 0) {
        if (value <= 0) return current;
        created = true;
        items.push({
          itemId: row.itemId,
          name: row.name,
          category: row.category,
          sellPrice: Math.max(1, Math.round(row.referencePrice || 0)),
          buyPrice: 0,
          listCount: value,
        });
        return { ...current, items };
      }
      const next = { ...items[index] };
      if (value > 0) next.listCount = value;
      else delete next.listCount;
      items[index] = next;
      return { ...current, items };
    });
    if (created) notify(`${row.name} 原本没定价，已按参考价填上架价，记得点保存`);
    setDirty(true);
  }

  /** 节点自己的开关值：null 表示没设过、值来自父节点。 */
  function explicitToggle(code: number, side: "sellEnabled" | "buyEnabled"): boolean | null {
    const row = catalog.categories.find((item) => item.code === code);
    if (!row) return null;
    const value = row[side];
    return value === undefined ? null : value;
  }

  /** 三态循环：继承 → 开 → 关 → 继承。继承态不是「关」，两者必须能分开表达。 */
  function cycleCategory(code: number, side: "sellEnabled" | "buyEnabled") {
    if (!canWrite) return;
    const current = explicitToggle(code, side);
    const next = current === null ? true : current ? false : null;
    const patch = side === "sellEnabled" ? { sellEnabled: next } : { buyEnabled: next };
    setCatalog((state) => {
      const categories = [...state.categories];
      const index = categories.findIndex((row) => row.code === code);
      if (index >= 0) {
        categories[index] = { ...categories[index], ...patch };
      } else {
        categories.push({ code, sellEnabled: null, buyEnabled: null, ...patch });
      }
      return { ...state, categories };
    });
    setDirty(true);
  }

  function applyBulk() {
    if (!page || selected.size === 0) {
      notify("先勾选要批量设置的商品");
      return;
    }
    const sell = Math.max(0, Math.round(Number(bulk.sellPrice) || 0));
    const buy = Math.max(0, Math.round(Number(bulk.buyPrice) || 0));
    const count = Math.max(0, Math.min(MAX_LIST_COUNT, Math.round(Number(bulk.listCount) || 0)));
    if (sell <= 0 && buy <= 0 && count <= 0) {
      notify("批量设置至少要填一个值");
      return;
    }
    // 一次算完再落盘：逐条调用 setPrice / setListCount 会因为 React 的状态批量
    // 更新读到旧数组，件数那一栏会被「这件还没有定价」的判断吞掉。
    const lookup = (itemId: number) =>
      page?.items.find((row) => row.itemId === itemId) ??
      fullRows?.find((row) => row.itemId === itemId);
    setCatalog((current) => {
      const map = new Map(current.items.map((item) => [item.itemId, item]));
      for (const itemId of selected) {
        const existing = map.get(itemId);
        // 没定价的新物品不会上架，单挂一个件数没有意义。
        if (!existing && sell <= 0 && buy <= 0) continue;
        const row = lookup(itemId);
        const base: AuctionBotCatalogItem =
          existing ?? {
            itemId,
            name: row?.name,
            category: row?.category ?? category,
            sellPrice: 0,
            buyPrice: 0,
          };
        const next = { ...base };
        if (sell > 0) next.sellPrice = sell;
        if (buy > 0) next.buyPrice = buy;
        if (count > 0) next.listCount = count;
        if (next.sellPrice <= 0 && next.buyPrice <= 0) map.delete(itemId);
        else map.set(itemId, next);
      }
      return { ...current, items: [...map.values()] };
    });
    setDirty(true);
    setSelected(new Set());
    notify(`已批量设置 ${selected.size} 件，记得点保存`);
  }

  /**
   * 单品「上架 / 不上架」。
   *
   * 这里用 hidden 而不是把上架价清零：价格 0 只在白名单模式下拦得住，白名单一关
   * 市场就退回「按公式全量上架」，0 价物品照样出现在拍卖行。hidden 是上架生成里
   * 的硬拦截（见 auction_bot_populate.go），与白名单开关无关——这才是管理员按下
   * 之后一定生效的语义。
   *
   * 还没定价的物品也要补一条 hidden 记录，否则保存后它不在定价表里，照样被上架。
   */
  function setListing(row: AuctionBotCatalogRow, onSale: boolean) {
    if (!canWrite || busy) return;
    setCatalog((current) => {
      const items = [...current.items];
      const index = items.findIndex((item) => item.itemId === row.itemId);
      if (onSale) {
        if (index < 0) return current;
        items[index] = { ...items[index], hidden: false };
      } else if (index >= 0) {
        items[index] = { ...items[index], hidden: true };
      } else {
        items.push({
          itemId: row.itemId,
          name: row.name,
          category: row.category ?? category,
          sellPrice: 0,
          buyPrice: 0,
          hidden: true,
        });
      }
      return { ...current, items };
    });
    setDirty(true);
  }

  /** 批量上下架：勾中的一次处理完，省得几十页里一个个点开关。 */
  function setListingSelected(onSale: boolean) {
    if (!canWrite || busy || selected.size === 0) {
      notify("先勾选要处理的商品");
      return;
    }
    const targets = new Map<number, AuctionBotCatalogRow>();
    for (const row of [...(page?.items ?? []), ...(fullRows ?? [])]) {
      if (selected.has(row.itemId)) targets.set(row.itemId, row);
    }
    setCatalog((current) => {
      const items = [...current.items];
      let changed = 0;
      for (const id of selected) {
        const index = items.findIndex((item) => item.itemId === id);
        if (onSale) {
          if (index >= 0 && items[index].hidden) {
            items[index] = { ...items[index], hidden: false };
            changed++;
          }
          continue;
        }
        if (index >= 0) {
          if (!items[index].hidden) {
            items[index] = { ...items[index], hidden: true };
            changed++;
          }
          continue;
        }
        const row = targets.get(id);
        items.push({
          itemId: id,
          name: row?.name,
          category: row?.category ?? category,
          sellPrice: 0,
          buyPrice: 0,
          hidden: true,
        });
        changed++;
      }
      return { ...current, items };
    });
    setDirty(true);
    setSelected(new Set());
    notify(`${onSale ? "上架" : "下架"}了 ${selected.size} 件，记得点保存`);
  }

  /** 单条恢复上架：只翻 hidden 标记，价格与分类原样留着。 */
  function restoreOne(itemId: number) {
    if (!canWrite || busy) return;
    setCatalog((current) => ({
      ...current,
      items: current.items.map((item) =>
        item.itemId === itemId ? { ...item, hidden: false } : item,
      ),
    }));
    setDirty(true);
  }

  /** 把隐藏的条目全部放回来。批量恢复比重建条目省事，也不怕记错原来的价格。 */
  function restoreHidden() {
    if (!canWrite || busy) return;
    const count = catalog.items.filter((item) => item.hidden).length;
    if (count === 0) {
      notify("没有已隐藏的条目");
      return;
    }
    setCatalog((current) => ({
      ...current,
      items: current.items.map((item) => (item.hidden ? { ...item, hidden: false } : item)),
    }));
    setDirty(true);
    notify(`已恢复 ${count} 条，记得点保存`);
  }

  /**
   * 一键勾选「名字有问题」的物品（名称为空 / 是键名 / 含未转义占位符）。
   *
   * 这类条目在本 PVF 里三千多条，手工翻页勾不现实。范围是**当前筛选**：
   * 分类选「全部」就是整张表，选了某个大类就只在这个大类里挑。
   */
  async function selectBrokenNames() {
    if (!live || busy) return;
    setBusy(true);
    try {
      await live.guard(async () => {
        const data = await readAuctionBotCatalogAll(live.http, { category, keyword: search });
        const hits = data.items.filter((row) => brokenNameReason(row.name) !== "");
        // 只有真的在定价表里的条目才谈得上「删」，否则勾了也没用。
        const removable = hits
          .filter((row) => priceOf.has(row.itemId) && !priceOf.get(row.itemId)?.hidden)
          .map((row) => row.itemId);
        setSelected(new Set(removable));
        if (hits.length === 0) {
          notify("当前范围内没有名称异常的物品");
        } else if (removable.length === 0) {
          notify(`找到 ${hits.length} 件名称异常，但都不在定价表里`);
        } else {
          notify(`已勾选 ${removable.length} 件名称异常的物品（共找到 ${hits.length} 件），确认后点「删除选中」`);
        }
      });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 勾选当前范围内的全部物品。
   *
   * 一页只有几十条，想给一整个分类统一件数时逐页勾太慢；这里直接把整棵子树的
   * 候选集读下来勾上（稀有度 / 职业 / 等级筛选同样生效）。已删除的不勾——它们
   * 已经不在库里了。
   */
  async function selectWholeScope() {
    if (!live || busy) return;
    setBusy(true);
    try {
      await live.guard(async () => {
        const data = await readAuctionBotCatalogAll(live.http, { category, keyword: search });
        const hits = data.items.filter(
          (row) => matchesClientFilters(row) && !hiddenIds.has(row.itemId),
        );
        setSelected(new Set(hits.map((row) => row.itemId)));
        notify(`已勾选当前范围 ${hits.length} 件，可以填「统一件数」后点应用到勾选`);
      });
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!live || busy || !canWrite) return;
    if (catalog.items.length > 30000) {
      notify("品类定价最多 30000 条，请减少后再保存");
      return;
    }
    setBusy(true);
    try {
      await live.guard(async () => {
        const next = await saveAuctionBotCatalog(live.http, view.catalogRevision, catalog);
        setDirty(false);
        onSaved(next);
        notify(
          catalog.enabled
            ? "品类定价已保存，市场按新白名单重建"
            : "品类定价已保存；白名单未启用，市场仍按公式全量上架",
        );
      });
    } finally {
      setBusy(false);
    }
  }

  function selectCategory(code: number) {
    // 根节点统一发 0：新旧两版游戏服都把它当「全部」，不依赖 40119 是否已被识别。
    setCategory(code === CATALOG_ROOT ? 0 : code);
    setOffset(0);
    setSelected(new Set());
    // 窄屏下选完就收起，回到表格；桌面端这行没有可见效果。
    setSideOpen(false);
    setExpanded((current) => {
      if (current.has(code)) return current;
      const next = new Set(current);
      next.add(code);
      return next;
    });
  }

  /** 选稀有度：先清空分页游标，全量由上面的 effect 负责拉。 */
  function selectRarity(value: number | null) {
    setRarity(value);
    setOffset(0);
    setSelected(new Set());
  }

  /** 选职业：和稀有度一样，条件一变就回到第一页，全量另行加载。 */
  function selectJob(value: string) {
    setJob(value);
    setOffset(0);
    setSelected(new Set());
  }

  /**
   * 改装备等级区间。空输入按 0 处理（这一端不限），并顺手把另一端拉平——
   * 下限大于上限时列表必定为空，不如直接改到合法区间。
   */
  function setLevelRange(side: "min" | "max", text: string) {
    const value = Math.max(0, Math.min(200, Math.round(Number(text) || 0)));
    if (side === "min") {
      setLevelMin(value);
      setLevelMax((current) => (current > 0 && value > current ? value : current));
    } else {
      setLevelMax(value);
      setLevelMin((current) => (current > 0 && value > 0 && value < current ? value : current));
    }
    setOffset(0);
  }

  /** 重置筛选：稀有度、职业、等级一起回到「不限」。 */
  function resetCatalogFilters() {
    setRarity(null);
    setJob("");
    setLevelMin(0);
    setLevelMax(0);
    setOffset(0);
    setSelected(new Set());
  }

  function toggleExpanded(code: number) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }

  /** 渲染一个树节点：点击行筛选，点箭头展开，右侧两个三态开关。
   * 继承态显示的是父级算下来的有效值，但用淡色区分，避免误以为是自己设的。 */
  function renderCategory(row: AuctionBotCatalogStat, depth: number): ReactNode {
    // 搜索时只保留命中节点的祖先链，并全部展开，省得还要一层层点开。
    const children = (childrenOf.get(row.code) ?? []).filter(
      (child) => !visibleCodes || visibleCodes.has(child.code),
    );
    const isExpanded = visibleCodes ? true : expanded.has(row.code);
    // 根节点发的是 0，所以它的高亮要按 0 判断。
    const active = row.code === CATALOG_ROOT ? category === 0 : category === row.code;
    const sellExplicit = explicitToggle(row.code, "sellEnabled");
    const buyExplicit = explicitToggle(row.code, "buyEnabled");
    const sellValue = sellExplicit === null ? row.sellEnabled : sellExplicit;
    const buyValue = buyExplicit === null ? row.buyEnabled : buyExplicit;

    return (
      <div key={row.code}>
        <div
          className={`catalog-category ${active ? "active" : ""}`}
          style={{ paddingLeft: 4 + depth * 11 }}
          role="button"
          tabIndex={0}
          onClick={() => selectCategory(row.code)}
          onKeyDown={(event) => {
            if (event.key === "Enter") selectCategory(row.code);
          }}
        >
          <span
            className="catalog-twisty"
            onClick={(event) => {
              event.stopPropagation();
              toggleExpanded(row.code);
            }}
          >
            {children.length === 0 ? null : isExpanded ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )}
          </span>
          <span title={`${row.code} · ${row.label}`}>{row.label}</span>
          <em className="muted">{goldText(row.items)}</em>
          <div className="catalog-toggles" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className={triClass(sellValue, sellExplicit === null)}
              disabled={!canWrite}
              title={triTitle(sellValue, sellExplicit === null, "上架")}
              onClick={() => cycleCategory(row.code, "sellEnabled")}
            >
              卖
            </button>
            <button
              type="button"
              className={triClass(buyValue, buyExplicit === null)}
              disabled={!canWrite}
              title={triTitle(buyValue, buyExplicit === null, "收购")}
              onClick={() => cycleCategory(row.code, "buyEnabled")}
            >
              收
            </button>
          </div>
        </div>
        {isExpanded && children.map((child) => renderCategory(child, depth + 1))}
      </div>
    );
  }

  // 稀有度模式下用本地筛出来的结果翻页，offset 变成数组下标；否则仍是服务端分页。
  // 已下架的行不藏起来，只标灰：勾掉开关当场消失会让人以为点错了，而且保存前
  // 想反悔还得去「已下架」面板里翻回来。
  const visibleRows = (source: AuctionBotCatalogRow[]) => source;

  const rows = visibleRows(
    filteredRows ? filteredRows.slice(offset, offset + CATALOG_PAGE_SIZE) : page?.items ?? [],
  );
  const pageStart = filteredRows
    ? Math.min(offset, Math.max(0, filteredRows.length - 1))
    : page?.offset ?? 0;
  // 服务端的 total 本来就只统计候选集（不含已下架），这里不再重复扣减。
  const viewTotal = filteredRows ? filteredRows.length : page?.total ?? 0;

  /** 服务端是否认识「每条件数」。老服务端不返回能力位，就整列隐藏——
   * 显示一列填完保存会被静默丢掉的输入框，比没有这一列更糟。 */
  const supportsQuantity = page?.supportsListCount === true;

  const scopeLabel = categoryPath(category, statsByCode) || "全部品类";

  return (
    <section className="glass catalog-panel">
      <div className="catalog-head">
        <strong className="catalog-head-title">品类与定价</strong>
        <label className="catalog-switch">
          <CheckBox
            label="启用白名单"
            checked={catalog.enabled}
            disabled={!canWrite || busy}
            onChange={() => {
              setCatalog((current) => ({ ...current, enabled: !current.enabled }));
              setDirty(true);
            }}
          />
          <span>启用白名单</span>
        </label>
        <div className="catalog-head-stats">
          <Pill tone="neutral">上架 {goldText(sellCount)}</Pill>
          <Pill tone="neutral">收购 {goldText(buyCount)}</Pill>
        </div>
        <span className="catalog-head-meta">
          候选 {goldText(totalItems)} 件 · 生效中 上架 {view.catalogSellItems} / 收购{" "}
          {view.catalogBuyItems}
        </span>
        <div className="catalog-head-actions">
          <button
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (rarity !== null) {
                setFull(null);
                setScan(null);
                setScanError(false);
                setOffset(0);
                setReloadTick((tick) => tick + 1);
                return;
              }
              void loadPage(category, search, offset);
            }}
          >
            <RefreshCw size={15} />
            刷新列表
          </button>
          <button className="primary" disabled={!dirty || busy || !canWrite} onClick={() => void commit()}>
            <Save size={15} />
            保存品类定价
          </button>
        </div>
      </div>

      {/* 说明默认折起来：这几行原来一直顶在表格上方，占掉接近半屏高度。 */}
      <details className="catalog-help">
        <summary>使用说明</summary>
        <p>
          分类树与游戏内拍卖行一致（全部 → 大类 → 子类 → 具体类型），点节点看该分类下的物品，点箭头展开下一级。
          「卖 / 收」是三态开关：虚线圈表示继承上级，点一下变实心绿（允许），再点变实心红（禁止），再点回到继承。
          不启用白名单时，市场按公式对全目录定价，这里的内容不生效；启用后只有「填了上架价」的物品会上架、
          只有「填了收购价」的物品会被扫拍，且挂单价高于收购价的不收。保存后按新配置整份重建市场。
          「件数」是每条挂单放几个：留空按自动规则（消耗品整组、最多 {DEFAULT_LIST_COUNT_CAP} 个；装备恒为 1），
          填了按填的来，但不会超过该物品的堆叠上限，也要先有上架价才生效。
        </p>
      </details>

      {/* 窄屏下分类树折成一个下拉式的折叠块，别让它独占首屏。 */}
      <button
        type="button"
        className="catalog-side-toggle"
        aria-expanded={sideOpen}
        onClick={() => setSideOpen((open) => !open)}
      >
        <PackageSearch size={15} />
        <span>{scopeLabel}</span>
        <ChevronDown size={15} className={`catalog-side-caret${sideOpen ? " open" : ""}`} />
      </button>

      <div className="catalog-body">
        <aside className={`catalog-side${sideOpen ? " open" : ""}`}>
          <div className="catalog-tree-search">
            <PackageSearch size={14} />
            <input
              value={catQuery}
              placeholder="搜索品类，如 短剑"
              aria-label="搜索品类"
              onChange={(event) => setCatQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setCatQuery("");
              }}
            />
            {catQuery ? (
              <button type="button" className="text-button" onClick={() => setCatQuery("")}>
                清除
              </button>
            ) : null}
          </div>
          {visibleCodes && visibleCodes.size === 0 ? (
            <p className="catalog-tree-empty muted">没有匹配「{catQuery.trim()}」的品类</p>
          ) : null}
          <div className="catalog-tree-scroll">
            <div
              className={`catalog-category${category === 0 ? " active" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => selectCategory(CATALOG_ROOT)}
              onKeyDown={(event) => {
                if (event.key === "Enter") selectCategory(CATALOG_ROOT);
              }}
            >
              <span className="catalog-twisty" />
              <span>全部品类</span>
              <em className="muted">{goldText(totalItems)}</em>
            </div>
            {hasTree
              ? (childrenOf.get(CATALOG_ROOT) ?? [])
                  .filter((row) => !visibleCodes || visibleCodes.has(row.code))
                  .map((row) => renderCategory(row, 0))
              : (page?.stats ?? [])
                  .filter((row) => !visibleCodes || visibleCodes.has(row.code))
                  .map((row) => renderCategory(row, 0))}
          </div>
          <div className="catalog-legend">
            <span className="catalog-tri inherit">卖</span>继承上级
            <span className="catalog-tri on">卖</span>开
            <span className="catalog-tri off">卖</span>关
          </div>
        </aside>

        <div className="catalog-main">
          <div className="catalog-filters">
            <RaritySelect
              value={rarity}
              counts={rarityCounts}
              total={fullRows ? fullRows.length : null}
              scanning={scanning}
              scan={scan}
              onChange={selectRarity}
              onOpen={() => setPrefetchKey(queryKey)}
            />

            {/* 装备等级区间：与物品查找页同一套写法，0/留空表示这一端不限。 */}
            <label className="catalog-level" aria-label="装备等级范围">
              <span>Lv</span>
              <input
                className="catalog-input"
                inputMode="numeric"
                aria-label="最低等级"
                placeholder="最低"
                value={levelMin > 0 ? levelMin : ""}
                onChange={(event) => setLevelRange("min", event.target.value)}
              />
              <em className="catalog-level-sep">-</em>
              <input
                className="catalog-input"
                inputMode="numeric"
                aria-label="最高等级"
                placeholder="最高"
                value={levelMax > 0 ? levelMax : ""}
                onChange={(event) => setLevelRange("max", event.target.value)}
              />
            </label>

            {/* 使用职业：选项来自当前范围里真实出现的标签，读过候选集才带件数。 */}
            <select
              className="catalog-job"
              aria-label="使用职业"
              value={job}
              onChange={(event) => selectJob(event.target.value)}
            >
              <option value="">全部职业</option>
              <option value={JOB_ANY}>不限职业</option>
              {jobOptions
                ? jobOptions.map(([tag, count]) => (
                    <option key={tag} value={tag}>
                      {usableJobLabel(tag)}（{goldText(count)}）
                    </option>
                  ))
                : Object.keys(USABLE_JOB_LABELS).map((tag) => (
                    <option key={tag} value={tag}>
                      {usableJobLabel(tag)}
                    </option>
                  ))}
            </select>

            {localMode ? (
              <button type="button" className="text-button" onClick={resetCatalogFilters}>
                重置筛选
              </button>
            ) : null}

            <div className="catalog-search">
              <Search size={14} />
              <input
                value={keyword}
                placeholder="搜索名称或物品 ID"
                aria-label="搜索名称或物品 ID"
                disabled={!canWrite}
                onChange={(event) => setKeyword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  // 面板将来若被嵌进 form，回车不能变成提交。
                  event.preventDefault();
                  setSearch(keyword.trim());
                  setOffset(0);
                }}
              />
              {keyword ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setKeyword("");
                    setSearch("");
                    setOffset(0);
                  }}
                >
                  <X size={13} />
                </button>
              ) : null}
            </div>
            <button
              className="secondary"
              onClick={() => {
                setSearch(keyword.trim());
                setOffset(0);
              }}
            >
              查询
            </button>

            <span className="catalog-scope">
              {scopeLabel}
              {rarity === null ? "" : ` · ${rarityName(rarity)}`}
              {job === "" ? "" : job === JOB_ANY ? " · 不限职业" : ` · ${usableJobLabel(job)}`}
              {levelMin > 0 || levelMax > 0
                ? ` · Lv ${levelMin > 0 ? levelMin : 0}-${levelMax > 0 ? levelMax : "∞"}`
                : ""}
              <em>共 {goldText(viewTotal)} 件</em>
            </span>

            {scanning ? (
              <span className="catalog-scan">
                {scan
                  ? `读取候选集 ${goldText(scan.loaded)} / ${goldText(scan.total)}`
                  : "读取候选集中…"}
              </span>
            ) : scanError && rarity !== null ? (
              <span className="catalog-scan is-error">读取候选集失败，点「刷新列表」重试</span>
            ) : null}
          </div>

          <div className="catalog-bulk">
            <span className="catalog-bulk-label">批量设置</span>
            <input
              className="catalog-input"
              inputMode="numeric"
              aria-label="统一上架价"
              placeholder="统一上架价"
              value={bulk.sellPrice}
              disabled={!canWrite}
              onChange={(event) => setBulk((current) => ({ ...current, sellPrice: event.target.value }))}
            />
            <input
              className="catalog-input"
              inputMode="numeric"
              aria-label="统一收购价"
              placeholder="统一收购价"
              value={bulk.buyPrice}
              disabled={!canWrite}
              onChange={(event) => setBulk((current) => ({ ...current, buyPrice: event.target.value }))}
            />
            {supportsQuantity ? (
              <input
                className="catalog-input catalog-input-count"
                inputMode="numeric"
                aria-label="统一每条件数"
                placeholder="统一件数"
                title={`每条挂单放几个；留空则按服务端自动规则（消耗品最多 ${DEFAULT_LIST_COUNT_CAP} 一组，装备 1 件）`}
                value={bulk.listCount}
                disabled={!canWrite}
                onChange={(event) => setBulk((current) => ({ ...current, listCount: event.target.value }))}
              />
            ) : null}
            <button className="secondary" disabled={!canWrite || selected.size === 0} onClick={applyBulk}>
              应用到勾选（{selected.size}）
            </button>
            <button
              type="button"
              className="secondary"
              disabled={!canWrite || busy}
              onClick={() => void selectBrokenNames()}
              title="一键勾选名称为空、名字是 name_745 这类键名、或含 %% 未转义占位符的物品"
            >
              勾选名称异常
            </button>
            <button
              type="button"
              className="secondary"
              disabled={!canWrite || busy}
              onClick={() => void selectWholeScope()}
              title="勾选当前分类（含稀有度筛选）下的全部物品，适合给一整类统一件数"
            >
              全选本分类
            </button>
            <button
              type="button"
              className="danger-button"
              disabled={!canWrite || busy || selected.size === 0}
              onClick={() => setListingSelected(false)}
              title="勾选的物品不上架；保存后立刻从假人市场消失。条目仍留在库里，可随时恢复"
            >
              下架选中（{selected.size}）
            </button>
            <button
              type="button"
              className="secondary"
              disabled={!canWrite || busy || selected.size === 0}
              onClick={() => setListingSelected(true)}
              title="把勾选的物品重新放回上架范围（只对已下架的条目有效）"
            >
              上架选中
            </button>
            <button
              type="button"
              className={offShelfOpen ? "text-button is-active" : "text-button"}
              disabled={!canWrite || busy}
              onClick={() => {
                setOffShelfOpen((open) => !open);
                setOffShelfOffset(0);
              }}
              title="候选集不返回已下架的条目，这里单独列出，方便逐件恢复"
            >
              已下架 {goldText(hiddenCount)} 件{offShelfOpen ? " · 收起" : " · 查看"}
            </button>
            {selected.size > 0 ? (
              <button type="button" className="text-button" onClick={() => setSelected(new Set())}>
                清空勾选
              </button>
            ) : null}
          </div>

          {offShelfOpen ? (
            <div className="catalog-offshelf">
              <div className="catalog-offshelf-head">
                <strong>已下架 {goldText(hiddenCount)} 件</strong>
                <input
                  className="catalog-input"
                  aria-label="筛选已下架物品"
                  placeholder="按 ID 或名称筛选"
                  value={offShelfQuery}
                  onChange={(event) => {
                    setOffShelfQuery(event.target.value);
                    setOffShelfOffset(0);
                  }}
                />
                <span className="muted">
                  命中 {goldText(offShelfRows.length)} 件
                </span>
                <button
                  type="button"
                  className="secondary"
                  disabled={!canWrite || busy || hiddenCount === 0}
                  onClick={restoreHidden}
                  title="把全部已下架条目放回上架范围"
                >
                  全部恢复上架
                </button>
                <button className="text-button" onClick={() => setOffShelfOpen(false)}>
                  收起
                </button>
              </div>
              <div className="table-scroll catalog-table">
                <table>
                  <thead>
                    <tr>
                      <th className="col-id">物品 ID</th>
                      <th className="col-name">名称</th>
                      <th className="col-cat">分类</th>
                      <th className="col-ref num">上架价</th>
                      <th className="col-buy num">收购价</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {offShelfRows.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="muted">
                          {hiddenCount === 0 ? "没有已下架的物品。" : "没有匹配的已下架物品。"}
                        </td>
                      </tr>
                    ) : (
                      offShelfPage.map((item) => (
                        <tr key={item.itemId}>
                          <td className="col-id muted">{item.itemId}</td>
                          <td className="col-name">
                            <span className="catalog-name">{item.name || "（无名）"}</span>
                          </td>
                          <td className="col-cat muted">
                            {categoryPath(item.category, statsByCode) || "未归类"}
                          </td>
                          <td className="col-ref num muted">{goldText(item.sellPrice || 0)}</td>
                          <td className="col-buy num muted">{goldText(item.buyPrice || 0)}</td>
                          <td>
                            <button
                              type="button"
                              className="secondary"
                              disabled={!canWrite || busy}
                              onClick={() => restoreOne(item.itemId)}
                            >
                              恢复上架
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <div className="catalog-pager">
                <button
                  className="secondary"
                  disabled={offShelfOffset <= 0}
                  onClick={() => setOffShelfOffset(Math.max(0, offShelfOffset - OFF_SHELF_PAGE_SIZE))}
                >
                  <ChevronLeft size={14} />
                  上一页
                </button>
                <span className="catalog-pager-info">
                  {offShelfRows.length === 0
                    ? "—"
                    : `${goldText(offShelfOffset + 1)}–${goldText(
                        Math.min(offShelfOffset + OFF_SHELF_PAGE_SIZE, offShelfRows.length),
                      )} / 共 ${goldText(offShelfRows.length)} 件`}
                </span>
                <button
                  className="secondary"
                  disabled={offShelfOffset + OFF_SHELF_PAGE_SIZE >= offShelfRows.length}
                  onClick={() => setOffShelfOffset(offShelfOffset + OFF_SHELF_PAGE_SIZE)}
                >
                  下一页
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          ) : null}

          <div className="table-scroll catalog-table">
            <table>
              <thead>
                <tr>
                  <th className="col-check">
                    <input
                      type="checkbox"
                      aria-label="全选本页"
                      checked={rows.length > 0 && rows.every((row) => selected.has(row.itemId))}
                      onChange={(event) => {
                        setSelected(
                          event.target.checked ? new Set(rows.map((row) => row.itemId)) : new Set(),
                        );
                      }}
                    />
                  </th>
                  <th className="col-id">物品 ID</th>
                  <th className="col-name">名称</th>
                  <th className="col-list">上架</th>
                  <th className="col-rarity">稀有度</th>
                  <th className="col-level">等级</th>
                  <th className="col-ref num">参考单价</th>
                  <th className="col-sell num">上架价</th>
                  {supportsQuantity ? <th className="col-count num">件数</th> : null}
                  <th className="col-buy num">收购价</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={supportsQuantity ? 10 : 9} className="muted">
                      {scanning
                        ? `正在读取候选集${scan ? ` ${goldText(scan.loaded)} / ${goldText(scan.total)}` : ""}…`
                        : localMode
                          ? "当前筛选条件下没有可上架的物品，试试放宽稀有度、职业或等级。"
                          : "这一分类没有可上架的物品。"}
                    </td>
                  </tr>
                )}
                {rows.map((row) => {
                  const policy = priceOf.get(row.itemId);
                  const offShelf = Boolean(policy?.hidden);
                  const rowClass = [
                    selected.has(row.itemId) ? "catalog-selected" : "",
                    offShelf ? "catalog-offshelf-row" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <tr key={row.itemId} className={rowClass}>
                      <td className="col-check">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${row.name}`}
                          checked={selected.has(row.itemId)}
                          onChange={(event) => {
                            setSelected((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(row.itemId);
                              else next.delete(row.itemId);
                              return next;
                            });
                          }}
                        />
                      </td>
                      <td className="col-id muted">{row.itemId}</td>
                      <td className="col-name">
                        <span className="catalog-name">{row.name || "（无名）"}</span>
                        {brokenNameReason(row.name) ? (
                          <em className="catalog-name-broken">{brokenNameReason(row.name)}</em>
                        ) : null}
                        <span className="catalog-row-hint">
                          <em className={`catalog-row-rarity rarity-${rarityName(row.rarity)}`}>
                            {rarityName(row.rarity)}
                          </em>
                          <span className="catalog-row-cat">{row.categoryLabel}</span>
                          {row.usableJobs?.length ? (
                            <span className="catalog-row-job">{usableJobsText(row.usableJobs)}</span>
                          ) : null}
                        </span>
                      </td>
                      <td className="col-list">
                        <button
                          type="button"
                          className={offShelf ? "catalog-tri off listing-switch" : "catalog-tri on listing-switch"}
                          disabled={!canWrite || busy}
                          aria-pressed={!offShelf}
                          aria-label={`${row.name} ${offShelf ? "上架" : "不上架"}`}
                          title={
                            offShelf
                              ? "当前不上架，点一下恢复上架（保存后生效）"
                              : "当前在售，点一下改成不上架（保存后生效）"
                          }
                          onClick={() => setListing(row, offShelf)}
                        >
                          {offShelf ? "停售" : "在售"}
                        </button>
                      </td>
                      <td className="col-rarity">
                        <span className={`rarity-${rarityName(row.rarity)}`}>{rarityName(row.rarity)}</span>
                      </td>
                      <td className="col-level muted">{row.minimumLevel}</td>
                      <td className="col-ref num muted">{goldText(row.referencePrice || 0)}</td>
                      <td className="col-sell" data-label="上架价">
                        <input
                          className="catalog-price"
                          type="number"
                          min={0}
                          aria-label={`${row.name} 上架价`}
                          value={policy?.sellPrice || 0}
                          disabled={!canWrite}
                          onChange={(event) => setPrice(row.itemId, "sellPrice", event.target.value)}
                        />
                      </td>
                      {supportsQuantity ? (
                        <td className="col-count" data-label="件数">
                          {row.stackLimit === 1 ? (
                            <span className="muted catalog-count-fixed" title="装备在拍卖行只能一件一条">
                              1
                            </span>
                          ) : (
                            <input
                              className="catalog-price catalog-count-input"
                              type="number"
                              min={0}
                              max={row.stackLimit > 1 ? row.stackLimit : MAX_LIST_COUNT}
                              placeholder="自动"
                              aria-label={`${row.name} 每条件数`}
                              title={
                                policy
                                  ? `每条挂单放几个，留空按自动规则（最多 ${DEFAULT_LIST_COUNT_CAP} 一组）；${
                                      row.stackLimit > 1 ? `上限受堆叠上限 ${row.stackLimit} 限制` : "该物品无堆叠上限"
                                    }`
                                  : "这件还没有定价，填了件数会按参考价自动补上架价"
                              }
                              value={policy?.listCount || ""}
                              disabled={!canWrite}
                              onChange={(event) => setListCount(row, event.target.value)}
                            />
                          )}
                        </td>
                      ) : null}
                      <td className="col-buy" data-label="收购价">
                        <input
                          className="catalog-price"
                          type="number"
                          min={0}
                          aria-label={`${row.name} 收购价`}
                          value={policy?.buyPrice || 0}
                          disabled={!canWrite}
                          onChange={(event) => setPrice(row.itemId, "buyPrice", event.target.value)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="catalog-pager">
            <button
              className="secondary"
              disabled={!page || pageStart <= 0 || rows.length === 0}
              onClick={() => setOffset(Math.max(0, pageStart - CATALOG_PAGE_SIZE))}
            >
              <ChevronLeft size={14} />
              上一页
            </button>
            <span className="catalog-pager-info">
              {rows.length === 0
                ? "—"
                : `${goldText(pageStart + 1)}–${goldText(pageStart + rows.length)} / 共 ${goldText(viewTotal)} 件`}
            </span>
            <button
              className="secondary"
              disabled={!page || rows.length === 0 || pageStart + rows.length >= viewTotal}
              onClick={() => setOffset(pageStart + CATALOG_PAGE_SIZE)}
            >
              下一页
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
