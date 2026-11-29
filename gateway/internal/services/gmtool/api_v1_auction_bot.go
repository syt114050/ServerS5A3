// api_v1_auction_bot.go 把面板上的「拍卖行假人」页面翻译成游戏服的私有管理指令。
//
// 网关自己不落库、不解析参数结构：配置的唯一真相在游戏服的设置仓储里，
// 参数、名录与品类定价都用 json.RawMessage 原样透传。这样游戏服以后加字段时，
// 网关不需要跟改，也不会因为字段名拼错而静默丢值。
//
// 三份配置各有独立版本号（参数 / 名录 / 品类定价），面板可以分别保存、互不覆盖；
// 保存时携带版本号，游戏服按它做冲突检测，避免两个管理员互相静默覆盖。
package gmtool

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"dnf90.local/gateway/internal/diagnostics"
	"dnf90.local/gateway/internal/modules/dnf/adminapi"
)

// auctionBotSpecialsBodyLimit 给特殊名录留的上限。名录是「物品 → 单价」的覆盖表，
// 512 KB 足够几千条，也能挡住误传的大文件。
const auctionBotSpecialsBodyLimit = 512 * 1024

// auctionBotCatalogBodyLimit 给整表品类定价留的上限。两万条 × 单条约 80 字节，
// 再算上 JSON 转义与中文名，8 MB 足够。
const auctionBotCatalogBodyLimit = 8 * 1024 * 1024

// auctionBotStaleHint 是游戏服在版本号过期时给出的提示原文。网关只能看到
// 字符串，用其中稳定的一段判断，命中就回 409 让面板提示刷新。
const auctionBotStaleHint = "已被其他人更新"

// v1AuctionBotRaw 判断透传字段是否「没给」。
//
// json.RawMessage 收到显式 null 时长度不为 0，直接透传下去游戏服会解成 nil
// 并回一句「缺少参数」，不如在网关就当成缺字段拒掉，面板能看到具体原因。
func v1AuctionBotRaw(raw json.RawMessage) (json.RawMessage, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, false
	}
	return raw, true
}

// v1AuctionBotCall 统一走游戏服的私有管理通道，并把失败翻译成面板能读的响应。
//
// fallback 是拿不到游戏服提示时的兜底文案：保存类错误游戏服会给出可直接展示的
// 中文提示（缺字段、版本过期、参数非法），读类错误则可能带内部细节，不外露。
func (s *Server) v1AuctionBotCall(
	w http.ResponseWriter,
	r *http.Request,
	req adminapi.Request,
	fallback string,
) (adminapi.Response, bool) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return adminapi.Response{}, false
	}
	out, err := s.deps.Runtime.Call(r.Context(), req)
	if err == nil {
		return out, true
	}
	message := strings.TrimSpace(out.Error)
	if message != "" && strings.Contains(message, auctionBotStaleHint) {
		v1Fail(w, r, 409, "revision_conflict", message, false)
		return out, false
	}
	diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-call-failed", errors.New(req.Action+": "+message))
	if message == "" || req.Action == "auction_bot_catalog_list" {
		message = fallback
	}
	v1Fail(w, r, 503, "game_api_unavailable", message, true)
	return out, false
}

// v1AuctionBotStatus 读参数、名录、品类定价与真实运行状态。
func (s *Server) v1ServerAuctionBot(w http.ResponseWriter, r *http.Request) {
	out, ok := s.v1AuctionBotCall(w, r, adminapi.Request{Action: "auction_bot_status"},
		"读取拍卖行假人状态失败，请稍后重试")
	if !ok {
		return
	}
	if len(out.AuctionBot) == 0 {
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务未返回拍卖行假人状态，请稍后重试", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: out.AuctionBot})
}

// v1ServerAuctionBotSave 全量保存参数。config 原样透传，游戏服按 revision 校验。
func (s *Server) v1ServerAuctionBotSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Revision *uint64         `json:"revision"`
		Config   json.RawMessage `json:"config"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotSpecialsBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少配置版本，请刷新后重试", false)
		return
	}
	config, ok := v1AuctionBotRaw(in.Config)
	if !ok {
		v1Fail(w, r, 400, "invalid_request", "缺少拍卖行假人参数", false)
		return
	}
	out, ok := s.v1AuctionBotCall(w, r, adminapi.Request{
		Action:     "save_auction_bot",
		Revision:   *in.Revision,
		AuctionBot: config,
	}, "保存拍卖行假人参数失败，请稍后重试")
	if !ok {
		return
	}
	if len(out.AuctionBot) == 0 {
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务未返回保存结果，请回读状态确认", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: out.AuctionBot})
}

// v1ServerAuctionBotSpecials 读特殊名录。名录与参数同源，从状态视图里取。
func (s *Server) v1ServerAuctionBotSpecials(w http.ResponseWriter, r *http.Request) {
	out, ok := s.v1AuctionBotCall(w, r, adminapi.Request{Action: "auction_bot_status"},
		"读取特殊名录失败，请稍后重试")
	if !ok {
		return
	}
	var view struct {
		Specials json.RawMessage `json:"specials"`
	}
	if err := json.Unmarshal(out.AuctionBot, &view); err != nil || len(view.Specials) == 0 {
		diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-specials-invalid", err)
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务返回的名录不可读，请稍后重试", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: view.Specials})
}

// v1ServerAuctionBotSpecialsSave 整表保存特殊名录。
func (s *Server) v1ServerAuctionBotSpecialsSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Revision *uint64         `json:"revision"`
		Prices   json.RawMessage `json:"prices"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotSpecialsBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少名录版本，请刷新后重试", false)
		return
	}
	prices, ok := v1AuctionBotRaw(in.Prices)
	if !ok {
		// 空名录是合法的（清空覆盖价），所以只要求字段存在。
		prices = json.RawMessage("[]")
	}
	payload, err := json.Marshal(map[string]json.RawMessage{"prices": prices})
	if err != nil {
		v1Fail(w, r, 400, "invalid_request", "名录内容无效", false)
		return
	}
	out, ok := s.v1AuctionBotCall(w, r, adminapi.Request{
		Action:             "save_auction_bot_specials",
		SpecialsRevision:   *in.Revision,
		AuctionBotSpecials: payload,
	}, "保存特殊名录失败，请稍后重试")
	if !ok {
		return
	}
	if len(out.AuctionBot) == 0 {
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务未返回保存结果，请回读状态确认", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: out.AuctionBot})
}

// auctionBotCatalogQuery 是列表接口的查询参数。字段名必须与游戏服
// auctionbot.CatalogQuery 逐字一致：网关原样透传，名字对不上会被当成 0 值，
// 表现就是永远只返回全量第一页、筛选点了没反应。
type auctionBotCatalogQuery struct {
	Category uint16 `json:"category"`
	Keyword  string `json:"keyword,omitempty"`
	Offset   int    `json:"offset"`
	Limit    int    `json:"limit"`
}

// v1ServerAuctionBotCatalog 读「大类 → 物品」候选列表，把管理员已填的价格合并进去。
//
// 候选集由游戏服按上架链路的同一套判定算出来（可交易、封装要求、商店价、协议上限），
// 网关不筛也不猜：前端自己筛会和真正上架的结果对不上，勾了却看不到最费排查。
//
// 第一次打开时有玩家在线要整份 PVF 现算，几十秒是可能的，所以走 CallLong；
// 路由层的读超时也单独放宽到 60 秒，见 api_v1.go。
func (s *Server) v1ServerAuctionBotCatalog(w http.ResponseWriter, r *http.Request) {
	qs := r.URL.Query()
	in := auctionBotCatalogQuery{Keyword: qs.Get("keyword")}
	for _, field := range []struct {
		name string
		dst  *int
	}{{"offset", &in.Offset}, {"limit", &in.Limit}} {
		raw := qs.Get(field.name)
		if raw == "" {
			continue
		}
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 {
			v1Fail(w, r, 400, "invalid_request", "分页参数无效，请刷新后重试", false)
			return
		}
		*field.dst = value
	}
	if raw := qs.Get("category"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > 65535 {
			v1Fail(w, r, 400, "invalid_request", "品类编号无效", false)
			return
		}
		in.Category = uint16(value)
	}
	payload, err := json.Marshal(in)
	if err != nil {
		v1Fail(w, r, 400, "invalid_request", "查询条件无效", false)
		return
	}
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	out, callErr := s.deps.Runtime.CallLong(r.Context(), adminapi.Request{
		Action:                 "auction_bot_catalog_list",
		AuctionBotCatalogQuery: payload,
	})
	if callErr != nil || len(out.AuctionBotCatalogPage) == 0 {
		diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-catalog-failed", callErr)
		v1Fail(w, r, 503, "game_api_unavailable", "读取品类物品列表失败，请稍后重试", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: out.AuctionBotCatalogPage})
}

// v1ServerAuctionBotCatalogSave 整表保存品类定价。
//
// 语义是「全量覆盖」而不是补丁：没提交的物品就等于不参与上架／收购。
// 版本号独立于参数和名录，三个面板可以各自保存、互不覆盖。
func (s *Server) v1ServerAuctionBotCatalogSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Revision *uint64         `json:"revision"`
		Catalog  json.RawMessage `json:"catalog"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotCatalogBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少品类定价版本，请刷新后重试", false)
		return
	}
	catalog, ok := v1AuctionBotRaw(in.Catalog)
	if !ok {
		v1Fail(w, r, 400, "invalid_request", "缺少品类定价", false)
		return
	}
	out, ok := s.v1AuctionBotCall(w, r, adminapi.Request{
		Action:            "save_auction_bot_catalog",
		CatalogRevision:   *in.Revision,
		AuctionBotCatalog: catalog,
	}, "保存品类定价失败，请稍后重试")
	if !ok {
		return
	}
	if len(out.AuctionBot) == 0 {
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务未返回保存结果，请回读状态确认", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: out.AuctionBot})
}
