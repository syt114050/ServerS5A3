// gmindexer 离线构建 GM 所需的索引，并按阶段拆分执行。
//
// 换一个 PVF 其实只需要三样东西：pvf.bin（8 秒）、quests 索引（8 秒）和
// items.json（约 18 分钟）。详情索引 item-details-v3-*.bin 是可选的懒加载产物，
// 缺失时控制台按请求实时投影，所以不必再挡在启动前面（原本还要多等 20 分钟）。
//
// 用法：
//
//	gmindexer -config indexer.json -mode pvf      只重建 PVF 目录索引
//	gmindexer -config indexer.json -mode quests   只重建任务索引
//	gmindexer -config indexer.json -mode summary  只重建物品摘要（启动所需）
//	gmindexer -config indexer.json -mode details  补充详情索引（可后台跑）
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"time"

	platformpvf "dnf90.local/gateway/internal/platform/pvf"
	"dnf90.local/gateway/internal/services/gmtool"
)

type fileConfig struct {
	PVFPath       string `json:"pvfPath"`
	PVFSha256     string `json:"pvfSha256"`
	PVFIndexPath  string `json:"pvfIndexPath"`
	ItemIndexPath string `json:"itemIndexPath"`
}

func main() {
	configPath := flag.String("config", "", "GM 的 indexer.json（读取 pvfPath/pvfSha256/pvfIndexPath/itemIndexPath）")
	mode := flag.String("mode", "", "pvf | quests | summary | details | all")
	pvfIndex := flag.String("pvf-index", "", "覆盖 PVF 目录索引路径")
	itemIndex := flag.String("item-index", "", "覆盖物品摘要/索引路径")
	flag.Parse()

	if *configPath == "" || *mode == "" {
		flag.Usage()
		os.Exit(2)
	}
	raw, err := os.ReadFile(*configPath)
	if err != nil {
		log.Fatalf("读取配置失败: %v", err)
	}
	var cfg fileConfig
	if err = json.Unmarshal(raw, &cfg); err != nil {
		log.Fatalf("解析配置失败: %v", err)
	}
	if *pvfIndex != "" {
		cfg.PVFIndexPath = *pvfIndex
	}
	if *itemIndex != "" {
		cfg.ItemIndexPath = *itemIndex
	}
	if cfg.PVFPath == "" || cfg.PVFSha256 == "" || cfg.PVFIndexPath == "" || cfg.ItemIndexPath == "" {
		log.Fatal("配置缺少 pvfPath/pvfSha256/pvfIndexPath/itemIndexPath")
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()

	if err = run(ctx, cfg, *mode); err != nil {
		log.Fatalf("失败: %v", err)
	}
}

func run(ctx context.Context, cfg fileConfig, mode string) error {
	logf := func(format string, args ...any) { log.Printf(format, args...) }

	if mode == "pvf" || mode == "all" {
		started := time.Now()
		if err := platformpvf.BuildDiskIndex(ctx, cfg.PVFPath, cfg.PVFSha256, cfg.PVFIndexPath); err != nil {
			return fmt.Errorf("PVF 目录索引: %w", err)
		}
		logf("pvf 索引就绪 path=%s elapsed=%s", cfg.PVFIndexPath, time.Since(started).Round(time.Second))
	}
	if mode == "pvf" {
		return nil
	}

	source, err := platformpvf.OpenDisk(cfg.PVFPath, cfg.PVFIndexPath, cfg.PVFSha256)
	if err != nil {
		return fmt.Errorf("打开 PVF: %w", err)
	}
	defer source.Close()

	switch mode {
	case "quests", "all":
		started := time.Now()
		report, err := gmtool.BuildQuestIndex(ctx, source, cfg.ItemIndexPath)
		if err != nil {
			return fmt.Errorf("任务索引: %w", err)
		}
		logf("任务索引就绪 quests=%d reused=%v elapsed=%s", report.Quests, report.Reused, time.Since(started).Round(time.Second))
		if mode == "quests" {
			return nil
		}
	}
	switch mode {
	case "summary", "all":
		started := time.Now()
		count, err := gmtool.BuildItemSummary(ctx, source, cfg.ItemIndexPath, func(msg string, args ...any) {
			log.Printf("%s %v", msg, args)
		})
		if err != nil {
			return fmt.Errorf("物品摘要: %w", err)
		}
		logf("物品摘要就绪 items=%d elapsed=%s", count, time.Since(started).Round(time.Second))
		if mode == "summary" {
			return nil
		}
	}
	switch mode {
	case "details", "all":
		started := time.Now()
		report, err := gmtool.BuildItemDetails(ctx, source, cfg.ItemIndexPath, func(msg string, args ...any) {
			log.Printf("%s %v", msg, args)
		})
		if err != nil {
			return fmt.Errorf("物品详情索引: %w", err)
		}
		logf("详情索引就绪 items=%d failed=%d reused=%v bytes=%d elapsed=%s",
			report.Items, report.Failed, report.Reused, report.Bytes, time.Since(started).Round(time.Second))
		return nil
	default:
		return fmt.Errorf("未知模式 %q（可选 pvf/quests/summary/details/all）", mode)
	}
}
