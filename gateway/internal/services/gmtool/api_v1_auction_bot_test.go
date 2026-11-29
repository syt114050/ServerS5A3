package gmtool

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"dnf90.local/gateway/internal/modules/dnf/adminapi"
)

// auctionBotStub 是一个最小的游戏服管理通道：记录收到的请求，按 action 回应。
// 这里刻意只做「原样回传」，因为网关的职责就是不解析参数、不补齐字段。
type auctionBotStub struct {
	requests []adminapi.Request
	reply    map[string]func(adminapi.Request) adminapi.Response
}

func (stub *auctionBotStub) start(t *testing.T) *adminapi.Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in adminapi.Request
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			t.Errorf("decode admin request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		stub.requests = append(stub.requests, in)
		out := adminapi.Response{Version: adminapi.Version, OK: true}
		if reply, ok := stub.reply[in.Action]; ok {
			out = reply(in)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(server.Close)
	client, err := adminapi.NewClient(server.URL+adminapi.Path, strings.Repeat("t", 40))
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func auctionBotFixture(t *testing.T, stub *auctionBotStub) (*Server, string) {
	t.Helper()
	s := &Server{
		cfg:      Config{Password: strings.Repeat("p", 48), Logger: func(string, ...any) {}},
		deps:     Deps{Runtime: stub.start(t)},
		www:      http.NotFoundHandler(),
		sessions: map[string]time.Time{},
	}
	token, err := s.startSession()
	if err != nil {
		t.Fatal(err)
	}
	return s, token
}

func TestAuctionBotV1StatusPassesServerViewThrough(t *testing.T) {
	stub := &auctionBotStub{reply: map[string]func(adminapi.Request) adminapi.Response{
		"auction_bot_status": func(adminapi.Request) adminapi.Response {
			// futureField 是网关不认识的字段：必须原样出现在响应里，
			// 否则游戏服加字段就得同步改网关。
			return adminapi.Response{
				Version: adminapi.Version, OK: true,
				AuctionBot: json.RawMessage(`{"config":{"enabled":true},"revision":7,"specialsRevision":2,"futureField":"kept"}`),
			}
		},
	}}
	s, token := auctionBotFixture(t, stub)
	status, out := v1TestCall(t, s, token, "GET", "/api/v1/server/auction-bot")
	if status != 200 {
		t.Fatal(status, out)
	}
	data, _ := out["data"].(map[string]any)
	if data["futureField"] != "kept" || data["revision"].(float64) != 7 {
		t.Fatal(data)
	}
	if len(stub.requests) != 1 || stub.requests[0].Action != "auction_bot_status" {
		t.Fatal(stub.requests)
	}
}

func TestAuctionBotV1SaveKeepsRevisionAndRawConfig(t *testing.T) {
	var got adminapi.Request
	stub := &auctionBotStub{reply: map[string]func(adminapi.Request) adminapi.Response{
		"save_auction_bot": func(in adminapi.Request) adminapi.Response {
			got = in
			return adminapi.Response{Version: adminapi.Version, OK: true, AuctionBot: json.RawMessage(`{"revision":8}`)}
		},
	}}
	s, token := auctionBotFixture(t, stub)
	body := `{"revision":7,"config":{"enabled":false,"unknownToGateway":123}}`
	if status, out := operationCall(s, token, "server/auction-bot", body, "", nil); status != 200 {
		t.Fatal(status, out)
	}
	if got.Action != "save_auction_bot" || got.Revision != 7 {
		t.Fatal(got)
	}
	var config map[string]any
	if err := json.Unmarshal(got.AuctionBot, &config); err != nil {
		t.Fatal(err)
	}
	if config["enabled"] != false || config["unknownToGateway"].(float64) != 123 {
		t.Fatal(config)
	}
}

func TestAuctionBotV1ValidationAndConflicts(t *testing.T) {
	stub := &auctionBotStub{reply: map[string]func(adminapi.Request) adminapi.Response{
		// 游戏服在版本过期时给出这句提示；网关据此回 409 让面板刷新。
		"save_auction_bot": func(adminapi.Request) adminapi.Response {
			return adminapi.Response{Version: adminapi.Version, OK: false, Error: "拍卖行假人设置已被其他人更新，请刷新后重试"}
		},
		"save_auction_bot_specials": func(adminapi.Request) adminapi.Response {
			return adminapi.Response{Version: adminapi.Version, OK: true, AuctionBot: json.RawMessage(`{"revision":3}`)}
		},
	}}
	s, token := auctionBotFixture(t, stub)
	for _, body := range []string{
		`{}`,
		`{"config":{"enabled":true}}`,
		`{"revision":1}`,
		`{"revision":1,"config":null}`,
	} {
		if status, out := operationCall(s, token, "server/auction-bot", body, "", nil); status != 400 {
			t.Fatalf("%s accepted: %d %v", body, status, out)
		}
	}
	status, out := operationCall(s, token, "server/auction-bot", `{"revision":1,"config":{}}`, "", nil)
	if status != 409 || out["error"].(map[string]any)["code"] != "revision_conflict" {
		t.Fatal(status, out)
	}

	// 名录：空数组是合法的（清空覆盖价），字段缺失才拒绝。
	if status, out := operationCall(s, token, "server/auction-bot/specials", `{"revision":1}`, "", nil); status != 200 {
		t.Fatal(status, out)
	}
	last := stub.requests[len(stub.requests)-1]
	if last.Action != "save_auction_bot_specials" || last.SpecialsRevision != 1 {
		t.Fatal(last)
	}
	var payload struct {
		Prices json.RawMessage `json:"prices"`
	}
	if err := json.Unmarshal(last.AuctionBotSpecials, &payload); err != nil || string(payload.Prices) != "[]" {
		t.Fatal(string(last.AuctionBotSpecials), err)
	}
	if status, out := operationCall(s, token, "server/auction-bot/specials", `{"prices":[]}`, "", nil); status != 400 {
		t.Fatal(status, out)
	}
}

func TestAuctionBotV1CatalogQueryAndPage(t *testing.T) {
	var got adminapi.Request
	stub := &auctionBotStub{reply: map[string]func(adminapi.Request) adminapi.Response{
		"auction_bot_catalog_list": func(in adminapi.Request) adminapi.Response {
			got = in
			return adminapi.Response{Version: adminapi.Version, OK: true,
				AuctionBotCatalogPage: json.RawMessage(`{"category":11,"total":1,"items":[{"itemId":7,"name":"短剑"}]}`)}
		},
	}}
	s, token := auctionBotFixture(t, stub)
	status, out := v1TestCall(t, s, token, "GET", "/api/v1/server/auction-bot/catalog?category=11&keyword=%E7%9F%AD%E5%89%91&offset=120&limit=60")
	if status != 200 {
		t.Fatal(status, out)
	}
	page, _ := out["data"].(map[string]any)
	if page["total"].(float64) != 1 {
		t.Fatal(page)
	}
	var query struct {
		Category uint16 `json:"category"`
		Keyword  string `json:"keyword"`
		Offset   int    `json:"offset"`
		Limit    int    `json:"limit"`
	}
	if err := json.Unmarshal(got.AuctionBotCatalogQuery, &query); err != nil {
		t.Fatal(err)
	}
	// 字段名必须与游戏服 auctionbot.CatalogQuery 一致，否则筛了没反应。
	if query.Category != 11 || query.Keyword != "短剑" || query.Offset != 120 || query.Limit != 60 {
		t.Fatal(query)
	}
	for _, path := range []string{
		"/api/v1/server/auction-bot/catalog?limit=-1",
		"/api/v1/server/auction-bot/catalog?category=70000",
		"/api/v1/server/auction-bot/catalog?offset=abc",
	} {
		if status, out := v1TestCall(t, s, token, "GET", path); status != 400 {
			t.Fatalf("%s accepted: %d %v", path, status, out)
		}
	}
}

func TestAuctionBotV1WithoutRuntimeIsUnavailable(t *testing.T) {
	s := &Server{cfg: Config{Password: strings.Repeat("p", 48), Logger: func(string, ...any) {}}, www: http.NotFoundHandler(), sessions: map[string]time.Time{}}
	token, err := s.startSession()
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/v1/server/auction-bot", "/api/v1/server/auction-bot/specials", "/api/v1/server/auction-bot/catalog"} {
		status, out := v1TestCall(t, s, token, "GET", path)
		if status != 503 || out["error"].(map[string]any)["code"] != "game_api_unavailable" {
			t.Fatalf("%s: %d %v", path, status, out)
		}
	}
}
