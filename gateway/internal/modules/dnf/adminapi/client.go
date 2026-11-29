package adminapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"
)

// Client is configured by the operator, never by a browser request. Credentials
// are sent only to the configured endpoint; redirects are always rejected.
type Client struct {
	endpoint, token string
	http            *http.Client
	// slow 与 http 共用连接池，但不设固定超时：个别动作（拍卖行品类候选集
	// 第一次打开时按整份 PVF 现算）冷启动要几十秒，固定 5 秒必然失败。
	// 走这条路径时由调用方的 context 决定上限，见 CallLong。
	slow *http.Client
}

const maxAdminResponseBytes int64 = 4 << 20

// longCallFallback 是 CallLong 在调用方没给截止时间时的兜底上限。
const longCallFallback = 90 * time.Second

func NewClient(endpoint, token string) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.User != nil || u.Host == "" || u.Path != Path || u.RawQuery != "" || u.Fragment != "" || len(token) < 32 {
		return nil, errors.New("invalid private game API configuration")
	}
	ip := net.ParseIP(u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && ip != nil && (ip.IsLoopback() || ip.IsPrivate())) {
		return nil, errors.New("game API requires HTTPS or a private IP endpoint")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.MaxIdleConns = 32
	transport.MaxIdleConnsPerHost = 16
	transport.IdleConnTimeout = 90 * time.Second
	redirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{
		endpoint: endpoint,
		token:    token,
		http:     &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: redirect},
		slow:     &http.Client{Transport: transport, Timeout: 0, CheckRedirect: redirect},
	}, nil
}

func (c *Client) Call(ctx context.Context, input Request) (Response, error) {
	// 空客户端是「未接入游戏服」的常态（本地 fixture），先判空再取字段。
	if c == nil {
		return Response{}, errors.New("game runtime API unavailable")
	}
	return c.call(ctx, input, c.http)
}

// CallLong 与 Call 相同，但把超时交给 context：只用于已知会超过默认预算的
// 只读动作。写操作不要走这里——保存失败时无法判断是否已经落库。
func (c *Client) CallLong(ctx context.Context, input Request) (Response, error) {
	if c == nil {
		return Response{}, errors.New("game runtime API unavailable")
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, longCallFallback)
		defer cancel()
	}
	return c.call(ctx, input, c.slow)
}

func (c *Client) call(ctx context.Context, input Request, client *http.Client) (Response, error) {
	var result Response
	if c == nil {
		return result, errors.New("game runtime API unavailable")
	}
	input.Version = Version
	raw, err := json.Marshal(input)
	if err != nil {
		return result, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", c.endpoint, bytes.NewReader(raw))
	if err != nil {
		return result, errors.New("invalid game runtime request")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return result, errors.New("game runtime API unavailable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return result, fmt.Errorf("game runtime API HTTP %d", resp.StatusCode)
	}
	raw, err = io.ReadAll(io.LimitReader(resp.Body, maxAdminResponseBytes+1))
	if err != nil || int64(len(raw)) > maxAdminResponseBytes {
		return result, errors.New("invalid game runtime response")
	}
	if err = json.Unmarshal(raw, &result); err != nil || result.Version != Version {
		return Response{}, errors.New("incompatible game runtime response")
	}
	if !result.OK {
		return result, errors.New("game runtime operation failed: " + result.Error)
	}
	return result, nil
}
