package gmtool

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"dnf90.local/gateway/internal/modules/dnf/adminapi"
	"dnf90.local/gateway/internal/modules/dnf/repository"
	"dnf90.local/gateway/internal/modules/dnf/testbenefits"
)

// 福利页的「泡点奖励」与「注册增点」。
//
// 注册增点直接复用 testbenefits 的注册赠送策略（dnf90_web_accounts_benefit_policy）：
// dnfbridge 在网页注册事务里快照该策略，角色首次创建时结算，因此这里只负责读写策略。
//
// 泡点奖励由本进程每分钟结算一次：online_snapshot 给出在线角色，角色摘要换算出账号，
// 按账号累计在线时长，达到间隔就给账号点券。结算表与点券写入在同一个事务里完成，
// 避免「扣了时长没发点券」或「重复发放」。

const (
	idleMinInterval     = 1
	idleMaxInterval     = 1440
	idleMaxDailyAmount  = int64(math.MaxInt32)
	idleMaxTickGrant    = 5
	idleGapTolerance    = 3 * time.Minute
	idleSweepInterval   = 60 * time.Second
	idleFirstSweepDelay = 20 * time.Second
	// 账号点券余额同样落在 dnf_account_metadata，与 GM 点券调整、发奖使用同一行。
	accountMetadataTableName = "dnf_account_metadata"
	accountCeraKey           = "account_cera"
	accountCeraSequenceKey   = "gm_currency_sequence_v1"
)

type idleBenefitsSettings struct {
	Revision        uint64 `json:"revision"`
	Enabled         bool   `json:"enabled"`
	IntervalMinutes int    `json:"intervalMinutes"`
	CeraPerTick     int64  `json:"ceraPerTick"`
	DailyCap        int64  `json:"dailyCap"`
}

type idleBenefitsStatus struct {
	Settings       idleBenefitsSettings `json:"settings"`
	OnlineAccounts *int                 `json:"onlineAccounts,omitempty"`
	TodayAccounts  int                  `json:"todayAccounts"`
	TodayMinutes   int64                `json:"todayMinutes"`
	TodayCera      int64                `json:"todayCera"`
	LastRunAt      string               `json:"lastRunAt,omitempty"`
	LastError      string               `json:"lastError,omitempty"`
	TickerActive   bool                 `json:"tickerActive"`
}

func (s *Server) idlePrefix() string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(s.cfg.Table)
}

// benefitDay 用 UTC+8 切日，让「每日上限」在玩家所在地的零点重置。
func benefitDay(now time.Time) string {
	return now.In(time.FixedZone("CST", 8*3600)).Format("2006-01-02")
}

func (s *Server) ensureIdleSchema(ctx context.Context) error {
	prefix := s.idlePrefix()
	if s.db == nil || prefix == "" {
		return errors.New("泡点奖励需要账号库连接")
	}
	settings := "CREATE TABLE IF NOT EXISTS " + prefix + `_benefit_idle (
		id TINYINT NOT NULL PRIMARY KEY,
		revision BIGINT UNSIGNED NOT NULL,
		enabled TINYINT(1) NOT NULL,
		interval_minutes INT NOT NULL,
		cera_per_tick BIGINT NOT NULL,
		daily_cap BIGINT NOT NULL,
		updated_at DATETIME(6) NOT NULL
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
	ledger := "CREATE TABLE IF NOT EXISTS " + prefix + `_benefit_idle_ledger (
		account_id VARCHAR(64) NOT NULL PRIMARY KEY,
		day CHAR(10) NOT NULL,
		seconds INT NOT NULL,
		cera BIGINT NOT NULL,
		last_tick_at DATETIME(6) NOT NULL,
		updated_at DATETIME(6) NOT NULL,
		KEY idx_idle_day (day)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
	seed := "INSERT IGNORE INTO " + prefix + `_benefit_idle (id,revision,enabled,interval_minutes,cera_per_tick,daily_cap,updated_at) VALUES (1,0,0,10,100,1000,UTC_TIMESTAMP(6))`
	for _, stmt := range []string{settings, ledger, seed} {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) loadIdleSettings(ctx context.Context) (idleBenefitsSettings, error) {
	var out idleBenefitsSettings
	prefix := s.idlePrefix()
	if s.db == nil || prefix == "" {
		return out, errors.New("泡点奖励需要账号库连接")
	}
	var enabled int
	err := s.db.QueryRowContext(ctx, "SELECT revision,enabled,interval_minutes,cera_per_tick,daily_cap FROM "+prefix+"_benefit_idle WHERE id=1").
		Scan(&out.Revision, &enabled, &out.IntervalMinutes, &out.CeraPerTick, &out.DailyCap)
	if err != nil {
		return out, err
	}
	out.Enabled = enabled == 1
	return out, nil
}

func (s *Server) saveIdleSettings(ctx context.Context, in idleBenefitsSettings) (idleBenefitsSettings, error) {
	prefix := s.idlePrefix()
	if s.db == nil || prefix == "" {
		return idleBenefitsSettings{}, errors.New("泡点奖励需要账号库连接")
	}
	enabled := 0
	if in.Enabled {
		enabled = 1
	}
	res, err := s.db.ExecContext(ctx, "UPDATE "+prefix+"_benefit_idle SET revision=revision+1,enabled=?,interval_minutes=?,cera_per_tick=?,daily_cap=?,updated_at=UTC_TIMESTAMP(6) WHERE id=1 AND revision=?",
		enabled, in.IntervalMinutes, in.CeraPerTick, in.DailyCap, in.Revision)
	if err != nil {
		return idleBenefitsSettings{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return idleBenefitsSettings{}, err
	}
	if affected != 1 {
		return idleBenefitsSettings{}, errBenefitSettingsConflict
	}
	in.Revision++
	in.Enabled = enabled == 1
	return in, nil
}

var errBenefitSettingsConflict = errors.New("设置已被其他窗口修改，请刷新后重试")

func validateIdleSettings(in idleBenefitsSettings) error {
	if in.IntervalMinutes < idleMinInterval || in.IntervalMinutes > idleMaxInterval {
		return errors.New("结算间隔须为 1 至 1440 分钟")
	}
	if in.CeraPerTick < 1 || in.CeraPerTick > idleMaxDailyAmount {
		return errors.New("每次发放点券须为 1 至 2147483647")
	}
	if in.DailyCap < 0 || in.DailyCap > idleMaxDailyAmount {
		return errors.New("每日上限须为 0 至 2147483647")
	}
	if in.DailyCap > 0 && in.DailyCap < in.CeraPerTick {
		return errors.New("每日上限不能低于单次发放")
	}
	return nil
}

func (s *Server) v1IdleBenefits(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		v1Fail(w, r, 400, "invalid_query", "此接口不接受查询参数", false)
		return
	}
	if err := s.ensureIdleSchema(r.Context()); err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	status, err := s.idleBenefitsStatus(r.Context())
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: status})
}

func (s *Server) idleBenefitsStatus(ctx context.Context) (idleBenefitsStatus, error) {
	settings, err := s.loadIdleSettings(ctx)
	if err != nil {
		return idleBenefitsStatus{}, err
	}
	out := idleBenefitsStatus{Settings: settings}
	prefix := s.idlePrefix()
	day := benefitDay(time.Now())
	_ = s.db.QueryRowContext(ctx, "SELECT COUNT(*),COALESCE(SUM(cera),0),COALESCE(SUM(seconds),0) FROM "+prefix+"_benefit_idle_ledger WHERE day=?", day).
		Scan(&out.TodayAccounts, &out.TodayCera, &out.TodayMinutes)

	s.idleMu.Lock()
	out.TickerActive = s.idleActive
	if !s.idleLastRun.IsZero() {
		out.LastRunAt = s.idleLastRun.UTC().Format(time.RFC3339)
	}
	out.LastError = s.idleLastError
	s.idleMu.Unlock()

	if runtime := s.deps.Runtime; runtime != nil {
		probeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		if snapshot, e := runtime.OnlineSnapshot(probeCtx); e == nil {
			if accounts, e := s.onlineAccounts(probeCtx, snapshot.Members); e == nil {
				count := len(accounts)
				out.OnlineAccounts = &count
			}
		}
	}
	return out, nil
}

func (s *Server) v1SaveIdleBenefits(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Revision        uint64 `json:"revision"`
		Enabled         bool   `json:"enabled"`
		IntervalMinutes int    `json:"intervalMinutes"`
		CeraPerTick     int64  `json:"ceraPerTick"`
		DailyCap        int64  `json:"dailyCap"`
	}
	if !v1Decode(w, r, &body) {
		return
	}
	in := idleBenefitsSettings{Revision: body.Revision, Enabled: body.Enabled, IntervalMinutes: body.IntervalMinutes, CeraPerTick: body.CeraPerTick, DailyCap: body.DailyCap}
	if err := validateIdleSettings(in); err != nil {
		v1Fail(w, r, 422, "invalid_idle_settings", err.Error(), false)
		return
	}
	if err := s.ensureIdleSchema(r.Context()); err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	saved, err := s.saveIdleSettings(r.Context(), in)
	switch {
	case errors.Is(err, errBenefitSettingsConflict):
		v1Fail(w, r, 409, "revision_conflict", err.Error(), false)
	case err != nil:
		s.v1Unavailable(w, r, err)
	default:
		s.logEvent("gm-benefit-idle-saved", "revision", saved.Revision, "enabled", saved.Enabled, "interval_minutes", saved.IntervalMinutes, "cera", saved.CeraPerTick, "daily_cap", saved.DailyCap)
		v1Reply(w, r, 200, v1Envelope{Data: map[string]any{"settings": saved}})
	}
}

type signupBenefitsStatus struct {
	Revision      uint64 `json:"revision"`
	AccountCera   int64  `json:"accountCera"`
	CharacterGold int64  `json:"characterGold"`
	Signups       int64  `json:"signups"`
	SignupCera    int64  `json:"signupCera"`
}

func (s *Server) v1SignupBenefits(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		v1Fail(w, r, 400, "invalid_query", "此接口不接受查询参数", false)
		return
	}
	if s.deps.Benefits == nil {
		v1Fail(w, r, 503, "benefits_unavailable", "当前服务未接入注册赠送", true)
		return
	}
	policy, err := s.deps.Benefits.Policy(r.Context())
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	out := signupBenefitsStatus{Revision: policy.Revision, AccountCera: policy.AccountCera, CharacterGold: policy.CharacterGold}
	prefix := s.idlePrefix()
	if s.db != nil && prefix != "" {
		_ = s.db.QueryRowContext(r.Context(), "SELECT COUNT(*),COALESCE(SUM(cera),0) FROM "+prefix+"_benefit_signup").
			Scan(&out.Signups, &out.SignupCera)
	}
	v1Reply(w, r, 200, v1Envelope{Data: out})
}

func (s *Server) v1SaveSignupBenefits(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Revision      uint64 `json:"revision"`
		AccountCera   int64  `json:"accountCera"`
		CharacterGold int64  `json:"characterGold"`
	}
	if !v1Decode(w, r, &body) {
		return
	}
	if s.deps.Benefits == nil {
		v1Fail(w, r, 503, "benefits_unavailable", "当前服务未接入注册赠送", true)
		return
	}
	policy, err := s.deps.Benefits.SavePolicy(r.Context(), testbenefits.Policy{Revision: body.Revision, AccountCera: body.AccountCera, CharacterGold: body.CharacterGold})
	switch {
	case err == nil:
		s.logEvent("gm-benefit-signup-saved", "revision", policy.Revision, "cera", policy.AccountCera, "gold", policy.CharacterGold)
		v1Reply(w, r, 200, v1Envelope{Data: map[string]any{"policy": policy}})
	case strings.Contains(err.Error(), "已被其他窗口修改"):
		v1Fail(w, r, 409, "revision_conflict", err.Error(), false)
	case err.Error() == "金额必须为 0 至 2147483647 的整数；0 表示关闭":
		v1Fail(w, r, 422, "invalid_signup_reward", err.Error(), false)
	default:
		s.v1Unavailable(w, r, err)
	}
}

// StartIdleBenefits 只在带账号库与在线快照的网关管理进程里启动。
func (s *Server) StartIdleBenefits(ctx context.Context) {
	if s == nil || s.db == nil || s.idlePrefix() == "" || s.deps.Runtime == nil {
		return
	}
	if err := s.ensureIdleSchema(ctx); err != nil {
		s.logEvent("gm-benefit-idle-schema-failed", "error", err.Error())
		return
	}
	s.idleMu.Lock()
	if s.idleActive {
		s.idleMu.Unlock()
		return
	}
	s.idleActive = true
	s.idleMu.Unlock()
	go func() {
		timer := time.NewTimer(idleFirstSweepDelay)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				s.runIdleSweep(ctx)
				timer.Reset(idleSweepInterval)
			}
		}
	}()
}

func (s *Server) runIdleSweep(ctx context.Context) {
	settings, err := s.loadIdleSettings(ctx)
	s.recordIdleRun(err)
	if err != nil || !settings.Enabled || settings.CeraPerTick <= 0 {
		return
	}
	sweep, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	snapshot, err := s.deps.Runtime.OnlineSnapshot(sweep)
	if err != nil {
		s.recordIdleRun(err)
		return
	}
	accounts, err := s.onlineAccounts(sweep, snapshot.Members)
	if err != nil {
		s.recordIdleRun(err)
		return
	}
	if len(accounts) == 0 {
		return
	}
	var firstErr error
	for _, account := range accounts {
		if sweep.Err() != nil {
			break
		}
		if _, err := s.creditIdleAccount(sweep, account, settings); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	s.recordIdleRun(firstErr)
}

func (s *Server) recordIdleRun(err error) {
	s.idleMu.Lock()
	s.idleLastRun = time.Now()
	if err != nil {
		s.idleLastError = err.Error()
	} else {
		s.idleLastError = ""
	}
	s.idleMu.Unlock()
}

// onlineAccounts 把在线角色换成去重后的账号；角色摘要不可用时返回错误而不是空名单，
// 免得把「读不到」当成「没人在线」而漏发。
func (s *Server) onlineAccounts(ctx context.Context, members []adminapi.OnlineMember) ([]string, error) {
	if len(members) == 0 {
		return nil, nil
	}
	group, err := s.repositories()
	if err != nil {
		return nil, err
	}
	reader, ok := group.Character.(repository.CharacterBatchSummaryReader)
	if !ok {
		return nil, errors.New("角色摘要读取不可用")
	}
	ids := make([]string, 0, len(members))
	for _, member := range members {
		ids = append(ids, strconv.FormatUint(uint64(member.CharacterID), 10))
	}
	summaries, err := reader.SummariesForCharacters(ctx, ids)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(summaries))
	accounts := make([]string, 0, len(summaries))
	for _, summary := range summaries {
		if summary.AccountID == "" || seen[summary.AccountID] {
			continue
		}
		seen[summary.AccountID] = true
		accounts = append(accounts, summary.AccountID)
	}
	return accounts, nil
}

func (s *Server) creditIdleAccount(ctx context.Context, accountID string, settings idleBenefitsSettings) (int64, error) {
	prefix := s.idlePrefix()
	now := time.Now().UTC()
	day := benefitDay(now)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var storedDay string
	var seconds int
	var todayCera int64
	var lastTick time.Time
	err = tx.QueryRowContext(ctx, "SELECT day,seconds,cera,last_tick_at FROM "+prefix+"_benefit_idle_ledger WHERE account_id=? FOR UPDATE", accountID).
		Scan(&storedDay, &seconds, &todayCera, &lastTick)
	if errors.Is(err, sql.ErrNoRows) {
		// 第一次看到该账号：只记录起点，不补发之前的离线时间。
		_, err = tx.ExecContext(ctx, "INSERT INTO "+prefix+"_benefit_idle_ledger (account_id,day,seconds,cera,last_tick_at,updated_at) VALUES (?,?,0,0,?,?)", accountID, day, now, now)
		if err != nil {
			return 0, err
		}
		return 0, tx.Commit()
	}
	if err != nil {
		return 0, err
	}
	if storedDay != day {
		seconds, todayCera = 0, 0
	}
	elapsed := now.Sub(lastTick)
	if elapsed < 0 || elapsed > idleGapTolerance {
		elapsed = 0
	}
	seconds += int(elapsed / time.Second)
	interval := settings.IntervalMinutes * 60
	granted := int64(0)
	for ticks := 0; ticks < idleMaxTickGrant && seconds >= interval; ticks++ {
		if settings.DailyCap > 0 && todayCera >= settings.DailyCap {
			seconds = 0
			break
		}
		amount := settings.CeraPerTick
		if settings.DailyCap > 0 && todayCera+amount > settings.DailyCap {
			amount = settings.DailyCap - todayCera
		}
		if amount <= 0 {
			seconds = 0
			break
		}
		if err = s.creditAccountCera(ctx, tx, accountID, amount); err != nil {
			return granted, err
		}
		seconds -= interval
		todayCera += amount
		granted += amount
	}
	_, err = tx.ExecContext(ctx, "UPDATE "+prefix+"_benefit_idle_ledger SET day=?,seconds=?,cera=?,last_tick_at=?,updated_at=? WHERE account_id=?", day, seconds, todayCera, now, now, accountID)
	if err != nil {
		return granted, err
	}
	if err = tx.Commit(); err != nil {
		return granted, err
	}
	if granted > 0 {
		s.logEvent("gm-benefit-idle-grant", "account_id", accountID, "cera", granted, "today_cera", todayCera)
	}
	return granted, nil
}

func (s *Server) creditAccountCera(ctx context.Context, tx *sql.Tx, accountID string, amount int64) error {
	var raw string
	err := tx.QueryRowContext(ctx, "SELECT entry_value FROM "+accountMetadataTableName+" WHERE account_id=? AND entry_key=? FOR UPDATE", accountID, accountCeraKey).Scan(&raw)
	current := int64(0)
	switch {
	case err == nil:
		current, err = strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil || current < 0 {
			return errors.New("账号点券余额无效")
		}
	case errors.Is(err, sql.ErrNoRows):
		current = 0
	default:
		return err
	}
	if amount <= 0 || current > math.MaxInt64-amount {
		return errors.New("账号点券余额超过上限")
	}
	next := strconv.FormatInt(current+amount, 10)
	if _, err = tx.ExecContext(ctx, "INSERT INTO "+accountMetadataTableName+" (account_id,entry_key,entry_value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE entry_value=VALUES(entry_value)", accountID, accountCeraKey, next); err != nil {
		return err
	}
	seqRaw := "0"
	_ = tx.QueryRowContext(ctx, "SELECT entry_value FROM "+accountMetadataTableName+" WHERE account_id=? AND entry_key=? FOR UPDATE", accountID, accountCeraSequenceKey).Scan(&seqRaw)
	seq, e := strconv.ParseInt(strings.TrimSpace(seqRaw), 10, 64)
	if e != nil || seq < 0 {
		seq = 0
	}
	if seq == math.MaxInt64 {
		return errors.New("账号点券版本超过上限")
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO "+accountMetadataTableName+" (account_id,entry_key,entry_value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE entry_value=VALUES(entry_value)", accountID, accountCeraSequenceKey, strconv.FormatInt(seq+1, 10))
	return err
}
