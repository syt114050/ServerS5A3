// Package adminapi defines the private game-runtime management contract.
// It contains no web panel, database connection, scheduler or game transport.
package adminapi

import (
	"encoding/json"

	"dnf90.local/gateway/internal/modules/dnf/moderation"
	"dnf90.local/gateway/internal/modules/dnf/onlineevent"
	"dnf90.local/gateway/internal/modules/dnf/qqbinding"
	"dnf90.local/gateway/internal/modules/dnf/repository"
)

const Version = 1
const Path = "/api/game/admin"

type Request struct {
	InventoryEdit   *InventoryEditRequest       `json:"inventoryEdit,omitempty"`
	QQChange        *qqbinding.Change           `json:"qqChange,omitempty"`
	QQCheck         *qqbinding.CheckResult      `json:"qqCheck,omitempty"`
	PasswordReset   *PasswordReset              `json:"passwordReset,omitempty"`
	QQAck           *moderation.QQAck           `json:"qqAck,omitempty"`
	QQ              string                      `json:"qq,omitempty"`
	QQSettings      *qqbinding.Settings         `json:"qqSettings,omitempty"`
	QQComplete      *qqbinding.Complete         `json:"qqComplete,omitempty"`
	QQQuery         *qqbinding.Query            `json:"qqQuery,omitempty"`
	ModerationQuery *moderation.Query           `json:"moderationQuery,omitempty"`
	BanChange       *moderation.BanChange       `json:"banChange,omitempty"`
	AccountID       string                      `json:"accountId,omitempty"`
	Version         int                         `json:"version"`
	Action          string                      `json:"action"`
	CharacterID     uint16                      `json:"characterId,omitempty"`
	Revision        uint64                      `json:"revision,omitempty"`
	Changes         []onlineevent.ControlChange `json:"changes,omitempty"`
	ListType        byte                        `json:"listType,omitempty"`
	Slot            int16                       `json:"slot,omitempty"`
	Stack           *repository.ItemStack       `json:"stack,omitempty"`

	// AUCTION-BOT:auction_bot_status / save_auction_bot / save_auction_bot_specials /
	// save_auction_bot_catalog / auction_bot_catalog_list 的入参。
	//
	// 参数、名录与品类定价都用 RawMessage 原样透传：网关不复制游戏服的参数结构，
	// 于是游戏服以后新增字段时网关不需要跟改，也不会因为字段名拼错而静默丢值。
	AuctionBot         json.RawMessage `json:"auctionBot,omitempty"`
	AuctionBotSpecials json.RawMessage `json:"auctionBotSpecials,omitempty"`
	// AuctionBotCatalog 是「卖什么买什么」的逐品类商品政策，与参数、名录各自独立版本。
	AuctionBotCatalog json.RawMessage `json:"auctionBotCatalog,omitempty"`
	// AuctionBotCatalogQuery 是分类物品列表的查询条件（分页）。
	AuctionBotCatalogQuery json.RawMessage `json:"auctionBotCatalogQuery,omitempty"`
	// SpecialsRevision / CatalogRevision 是名录与商品政策各自的版本号
	// （参数走公共 Revision），三者互不影响。
	SpecialsRevision uint64 `json:"specialsRevision,omitempty"`
	CatalogRevision  uint64 `json:"catalogRevision,omitempty"`
}

type Response struct {
	InventoryEdit      *InventoryEditStatus         `json:"inventoryEdit,omitempty"`
	QQChecks           []qqbinding.Check            `json:"qqChecks,omitempty"`
	QQChanged          bool                         `json:"qqChanged,omitempty"`
	PasswordReset      *PasswordResetResult         `json:"passwordReset,omitempty"`
	ErrorCode          string                       `json:"errorCode,omitempty"`
	BanTargets         *moderation.BanTargets       `json:"banTargets,omitempty"`
	QQActions          []moderation.QQAction        `json:"qqActions,omitempty"`
	QQBlocked          bool                         `json:"qqBlocked,omitempty"`
	QQSettings         *qqbinding.Settings          `json:"qqSettings,omitempty"`
	QQBinding          *qqbinding.Binding           `json:"qqBinding,omitempty"`
	QQBindings         *qqbinding.Page              `json:"qqBindings,omitempty"`
	Clears             *moderation.ClearPage        `json:"clears,omitempty"`
	Bans               *moderation.BanPage          `json:"bans,omitempty"`
	Ban                *moderation.Ban              `json:"ban,omitempty"`
	ModerationAccounts *moderation.AccountPage      `json:"moderationAccounts,omitempty"`
	CharacterEdit      *CharacterEditStatus         `json:"characterEdit,omitempty"`
	AccountEdit        *AccountEditStatus           `json:"accountEdit,omitempty"`
	OnlineSnapshot     *OnlineSnapshot              `json:"onlineSnapshot,omitempty"`
	Version            int                          `json:"version"`
	OK                 bool                         `json:"ok"`
	Error              string                       `json:"error,omitempty"`
	Online             bool                         `json:"online"`
	Activities         *onlineevent.ControlSnapshot `json:"activities,omitempty"`
	PremiumTypes       []int64                      `json:"premiumTypes,omitempty"`
	CrystalCubeItemIDs [6]int64                     `json:"crystalCubeItemIds,omitempty"`
	StackRow           []byte                       `json:"stackRow,omitempty"`

	// AUCTION-BOT:假人市场管理动作的返回。原样透传游戏服的视图，
	// 网关不解析也不补齐字段——面板看到的就是游戏服此刻的真实状态。
	AuctionBot json.RawMessage `json:"auctionBot,omitempty"`
	// AuctionBotCatalogPage 是分类物品列表的查询结果。
	AuctionBotCatalogPage json.RawMessage `json:"auctionBotCatalogPage,omitempty"`
}
