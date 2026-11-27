package gmtool

import (
	"context"
	"database/sql"
	"os"
	"testing"
	"time"

	_ "github.com/go-sql-driver/mysql"
)

// 一次性集成验证：需要 IDLE_TEST_DSN 指向可写的 dnf_local 库。
// 只使用 zz_idle_test 前缀的临时表与 zz-idle-test 账号，结束后清理。
func TestIdleBenefitsCredit(t *testing.T) {
	dsn := os.Getenv("IDLE_TEST_DSN")
	if dsn == "" {
		t.Skip("IDLE_TEST_DSN not set")
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	prefix := "zz_idle_test"
	s := &Server{db: db, cfg: Config{Table: prefix}}
	if err = s.ensureIdleSchema(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() {
		for _, table := range []string{prefix + "_benefit_idle", prefix + "_benefit_idle_ledger"} {
			_, _ = db.Exec("DROP TABLE IF EXISTS " + table)
		}
		_, _ = db.Exec("DELETE FROM "+accountMetadataTableName+" WHERE account_id='zz-idle-test'")
	}()
	account := "zz-idle-test"
	_, _ = db.Exec("DELETE FROM "+accountMetadataTableName+" WHERE account_id=?", account)
	if _, err = db.Exec("INSERT INTO "+accountMetadataTableName+" (account_id,entry_key,entry_value) VALUES (?,'account_cera','0')", account); err != nil {
		t.Fatal(err)
	}
	day := benefitDay(time.Now())
	seed := func(seconds int, cera int64, ago time.Duration) {
		if _, err := db.Exec("REPLACE INTO "+prefix+"_benefit_idle_ledger (account_id,day,seconds,cera,last_tick_at,updated_at) VALUES (?,?,?,?,?,?)", account, day, seconds, cera, time.Now().UTC().Add(-ago), time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
	}
	settings := idleBenefitsSettings{Enabled: true, IntervalMinutes: 1, CeraPerTick: 10, DailyCap: 0}

	// 第一次看到账号只记录起点，不补发。
	if granted, err := s.creditIdleAccount(ctx, account, settings); err != nil || granted != 0 {
		t.Fatalf("first sight granted=%d err=%v", granted, err)
	}
	// 累计 90 秒 → 恰好一次。
	seed(0, 0, 90*time.Second)
	if granted, err := s.creditIdleAccount(ctx, account, settings); err != nil || granted != 10 {
		t.Fatalf("expect 10, got %d err=%v", granted, err)
	}
	// 无新增时长 → 不重复发放。
	if granted, err := s.creditIdleAccount(ctx, account, settings); err != nil || granted != 0 {
		t.Fatalf("expect 0, got %d err=%v", granted, err)
	}
	// 每日上限 15，已有 10 → 只补 5。
	seed(30, 10, 90*time.Second)
	capped := settings
	capped.DailyCap = 15
	if granted, err := s.creditIdleAccount(ctx, account, capped); err != nil || granted != 5 {
		t.Fatalf("expect capped 5, got %d err=%v", granted, err)
	}
	var balance string
	if err = db.QueryRow("SELECT entry_value FROM "+accountMetadataTableName+" WHERE account_id=? AND entry_key='account_cera'", account).Scan(&balance); err != nil {
		t.Fatal(err)
	}
	if balance != "15" {
		t.Fatalf("balance=%s want 15", balance)
	}
	// 间隔 10 分钟的规则即便攒够多分钟，也不会超过上限。
	if granted, err := s.creditIdleAccount(ctx, account, capped); err != nil || granted != 0 {
		t.Fatalf("capped account granted=%d err=%v", granted, err)
	}
}
