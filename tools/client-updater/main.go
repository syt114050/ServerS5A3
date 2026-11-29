// DNF90 客户端更新器
//
// 流程：拉取服务端清单 -> 逐个文件算本地 MD5 -> 与清单一致则跳过 ->
// 不一致才下载 -> 下载后校验 MD5（以及清单带 SHA256 时的 SHA256）->
// 备份旧文件并原子替换。
//
// 只依赖标准库，交叉编译为单文件 Windows exe。
package main

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	appVersion = "1.0.0"
	userAgent  = "DNF90-ClientUpdater/" + appVersion
)

// 部署相关的两个值在编译期注入，仓库里不出现具体服务器地址与证书指纹：
//
//	go build -trimpath -ldflags "\
//	  -X main.defaultManifest=https://<host>:8443/launcher/client-update.json \
//	  -X main.certificatePin=<证书 SHA256>"
//
// 分发给玩家的是注入了真实值的单文件 exe；源码本身保持中立。
var (
	// defaultManifest 更新清单地址；留空则必须用 --manifest 传入。
	defaultManifest = ""
	// certificatePin 玩家网关自签证书的 SHA256 指纹；留空则退回系统根证书校验。
	certificatePin = ""
)

type manifestFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	MD5    string `json:"md5"`
	SHA256 string `json:"sha256"`
	URL    string `json:"url"`
}

type manifest struct {
	Version     string         `json:"version"`
	GeneratedAt string         `json:"generatedAt"`
	BaseURL     string         `json:"baseUrl"`
	Files       []manifestFile `json:"files"`
}

type options struct {
	dir      string
	manifest string
	check    bool
	files    string
	noPause  bool
	timeout  time.Duration
}

func main() {
	initConsole()
	opt := parseFlags()
	code := run(opt)
	if !opt.noPause {
		fmt.Print("\n按回车键退出…")
		_, _ = fmt.Scanln()
	}
	os.Exit(code)
}

func parseFlags() options {
	var opt options
	flag.StringVar(&opt.dir, "dir", "", "客户端目录（默认：更新器所在目录，其次当前目录）")
	flag.StringVar(&opt.manifest, "manifest", defaultManifest, "更新清单地址")
	flag.BoolVar(&opt.check, "check", false, "只检查是否需要更新，不下载")
	flag.StringVar(&opt.files, "file", "", "只处理指定文件，逗号分隔（调试用）")
	flag.BoolVar(&opt.noPause, "no-pause", false, "结束后不等待回车")
	flag.DurationVar(&opt.timeout, "timeout", 60*time.Second, "清单请求超时")
	flag.Parse()
	return opt
}

func run(opt options) int {
	fmt.Printf("DNF90 客户端更新器 v%s\n", appVersion)
	if strings.TrimSpace(opt.manifest) == "" {
		fail("没有配置更新清单地址。\n请用 --manifest <https://…/launcher/client-update.json> 指定，\n或使用注入了默认地址的发布版更新器。")
		return 1
	}
	fmt.Printf("清单地址：%s\n", opt.manifest)

	client := newPinnedClient()
	ctx := context.Background()

	m, err := fetchManifest(ctx, client, opt.manifest, opt.timeout)
	if err != nil {
		fail("读取更新清单失败：%v", err)
		return 1
	}
	if len(m.Files) == 0 {
		fail("更新清单为空，已停止（避免误删或误改客户端）。")
		return 1
	}
	if len(m.Files) > 2000 {
		fail("更新清单文件数异常（%d），已停止。", len(m.Files))
		return 1
	}
	fmt.Printf("服务端版本：%s（生成于 %s）\n", m.Version, m.GeneratedAt)

	root, err := resolveClientDir(opt.dir)
	if err != nil {
		fail("%v", err)
		return 1
	}
	fmt.Printf("客户端目录：%s\n\n", root)

	files := filterFiles(m.Files, opt.files)
	if len(files) == 0 {
		fail("没有匹配的文件可处理。")
		return 1
	}

	type pending struct {
		file  manifestFile
		local string
		size  int64
		md5   string
	}
	var todo []pending
	skipped := 0
	for i, f := range files {
		rel, err := safeRel(f.Path)
		if err != nil {
			fail("[%d/%d] 清单路径不安全：%q（%v）", i+1, len(files), f.Path, err)
			return 1
		}
		local := filepath.Join(root, rel)
		fmt.Printf("[%d/%d] %s  %.1f MB\n", i+1, len(files), f.Path, float64(f.Size)/1024/1024)
		size, sum, err := localDigest(local)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			fail("  读取本地文件失败：%v", err)
			return 1
		}
		if err == nil && size == f.Size && strings.EqualFold(sum, f.MD5) {
			fmt.Printf("  MD5 %s 本地一致，跳过\n", short(sum))
			skipped++
			continue
		}
		if err != nil {
			fmt.Printf("  本地缺失，需要下载\n")
		} else {
			fmt.Printf("  MD5 不一致（本地 %s / 服务端 %s），需要下载\n", short(sum), short(f.MD5))
		}
		todo = append(todo, pending{file: f, local: local, size: size, md5: sum})
	}

	if len(todo) == 0 {
		fmt.Printf("\n已是最新：%d 个文件全部一致，无需更新。\n", skipped)
		return 0
	}
	fmt.Printf("\n需要更新 %d 个文件，跳过 %d 个。\n", len(todo), skipped)
	if opt.check {
		fmt.Println("（--check 模式，未下载任何文件）")
		return 2
	}

	updated := 0
	for _, item := range todo {
		if err := updateOne(ctx, client, m, item.file, item.local); err != nil {
			fail("更新 %s 失败：%v", item.file.Path, err)
			return 1
		}
		updated++
	}
	fmt.Printf("\n更新完成：%d 个文件已更新，%d 个文件跳过。\n", updated, skipped)
	return 0
}

func filterFiles(files []manifestFile, csv string) []manifestFile {
	if strings.TrimSpace(csv) == "" {
		return files
	}
	want := map[string]bool{}
	for _, s := range strings.Split(csv, ",") {
		if s = strings.TrimSpace(s); s != "" {
			want[strings.ToLower(s)] = true
		}
	}
	var out []manifestFile
	for _, f := range files {
		if want[strings.ToLower(f.Path)] || want[strings.ToLower(filepath.Base(f.Path))] {
			out = append(out, f)
		}
	}
	return out
}

func resolveClientDir(explicit string) (string, error) {
	var candidates []string
	if explicit != "" {
		candidates = append(candidates, explicit)
	} else {
		if exe, err := os.Executable(); err == nil {
			dir := filepath.Dir(exe)
			candidates = append(candidates, dir, filepath.Dir(dir))
		}
		if wd, err := os.Getwd(); err == nil {
			candidates = append(candidates, wd)
		}
	}
	for _, c := range candidates {
		abs, err := filepath.Abs(c)
		if err != nil {
			continue
		}
		if looksLikeClient(abs) {
			return abs, nil
		}
	}
	return "", fmt.Errorf("没有找到客户端目录（需要包含 Script.pvf / ImagePacks2 / DNF.exe）。\n请把更新器放进客户端目录，或用 --dir \"D:\\Game\\client\" 指定。")
}

func looksLikeClient(dir string) bool {
	for _, name := range []string{"Script.pvf", "DNF.exe", "ImagePacks2"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return true
		}
	}
	return false
}

func safeRel(p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" {
		return "", errors.New("空路径")
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, ":") {
		return "", errors.New("不允许绝对路径")
	}
	clean := path.Clean(p)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", errors.New("不允许跳出客户端目录")
	}
	for _, seg := range strings.Split(clean, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", errors.New("非法路径段")
		}
	}
	return filepath.FromSlash(clean), nil
}

func newPinnedClient() *http.Client {
	tr := &http.Transport{Proxy: http.ProxyFromEnvironment}
	pin := strings.ToLower(strings.TrimSpace(certificatePin))
	if pin == "" {
		// 未注入指纹时按系统根证书校验，不做任何降级。
		return &http.Client{Transport: tr}
	}
	tr.TLSClientConfig = &tls.Config{
		// 证书自签，改为固定指纹校验（等价于 pinning），不依赖系统根证书。
		InsecureSkipVerify: true,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errors.New("服务器未提供证书")
			}
			sum := sha256.Sum256(cs.PeerCertificates[0].Raw)
			got := hex.EncodeToString(sum[:])
			if got != pin {
				return fmt.Errorf("服务器证书指纹不匹配（%s）", short(got))
			}
			return nil
		},
	}
	return &http.Client{Transport: tr}
}

func fetchManifest(ctx context.Context, client *http.Client, url string, timeout time.Duration) (*manifest, error) {
	if err := requireHTTPS(url); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	var m manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("清单格式错误：%w", err)
	}
	if m.BaseURL == "" {
		m.BaseURL = strings.TrimSuffix(url, "/launcher/client-update.json")
	}
	if err := requireHTTPS(m.BaseURL); err != nil {
		return nil, fmt.Errorf("清单下载地址无效：%w", err)
	}
	for i := range m.Files {
		f := &m.Files[i]
		f.MD5 = strings.ToLower(strings.TrimSpace(f.MD5))
		f.SHA256 = strings.ToLower(strings.TrimSpace(f.SHA256))
		if len(f.MD5) != 32 || !isHex(f.MD5) {
			return nil, fmt.Errorf("%s 的 MD5 无效", f.Path)
		}
		if f.SHA256 != "" && (len(f.SHA256) != 64 || !isHex(f.SHA256)) {
			return nil, fmt.Errorf("%s 的 SHA256 无效", f.Path)
		}
		if f.Size <= 0 {
			return nil, fmt.Errorf("%s 的大小无效", f.Path)
		}
		if f.URL == "" {
			if f.SHA256 == "" {
				return nil, fmt.Errorf("%s 缺少下载地址", f.Path)
			}
			f.URL = "/blobs/" + f.SHA256
		}
	}
	return &m, nil
}

func updateOne(ctx context.Context, client *http.Client, m *manifest, f manifestFile, local string) error {
	if err := os.MkdirAll(filepath.Dir(local), 0o755); err != nil {
		return err
	}
	part := local + ".dnfupdate.part"
	url := resolveURL(m.BaseURL, f.URL)

	var lastErr error
	for attempt := 1; attempt <= 3; attempt++ {
		if attempt > 1 {
			fmt.Printf("  第 %d 次重试（断点续传）…\n", attempt-1)
			time.Sleep(2 * time.Second)
		}
		if err := download(ctx, client, url, part, f.Size); err != nil {
			lastErr = err
			continue
		}
		md5sum, sha, size, err := fileDigests(part)
		if err != nil {
			lastErr = err
			continue
		}
		if size != f.Size {
			lastErr = fmt.Errorf("大小不符：下载 %d，清单 %d", size, f.Size)
			_ = os.Remove(part)
			continue
		}
		if !strings.EqualFold(md5sum, f.MD5) {
			lastErr = fmt.Errorf("MD5 校验失败：下载 %s，清单 %s", short(md5sum), short(f.MD5))
			_ = os.Remove(part)
			continue
		}
		if f.SHA256 != "" && !strings.EqualFold(sha, f.SHA256) {
			lastErr = fmt.Errorf("SHA256 校验失败：下载 %s，清单 %s", short(sha), short(f.SHA256))
			_ = os.Remove(part)
			continue
		}
		fmt.Printf("  下载完成，MD5 %s 校验通过\n", short(md5sum))
		backup, err := replaceFile(local, part)
		if err != nil {
			return err
		}
		if backup != "" {
			fmt.Printf("  已替换，旧文件备份为 %s\n", filepath.Base(backup))
		} else {
			fmt.Printf("  已替换\n")
		}
		return nil
	}
	return lastErr
}

func download(ctx context.Context, client *http.Client, url, part string, total int64) error {
	var offset int64
	if st, err := os.Stat(part); err == nil && st.Size() > 0 && st.Size() < total {
		offset = st.Size()
		fmt.Printf("  发现断点 %.1f MB，继续下载\n", float64(offset)/1024/1024)
	} else if err == nil && st.Size() >= total {
		// 上次已下完但没来得及替换，直接复用，交给上层校验。
		return nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusPartialContent:
		// 正常续传
	case http.StatusOK:
		if offset > 0 {
			offset = 0 // 服务端不支持 Range，从头来
		}
	case http.StatusRequestedRangeNotSatisfiable:
		// 本地 part 可能已经完整，交给上层校验。
		return nil
	default:
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > 0 && offset+resp.ContentLength != total {
		// 允许压缩传输导致的差异，但至少校验最终大小。
	}
	flags := os.O_CREATE | os.O_WRONLY
	if offset > 0 {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}
	out, err := os.OpenFile(part, flags, 0o644)
	if err != nil {
		return err
	}
	defer out.Close()

	pw := &progress{total: total, done: offset, started: time.Now(), last: time.Now()}
	pw.print(true)
	if _, err := io.CopyBuffer(io.MultiWriter(out, pw), resp.Body, make([]byte, 256<<10)); err != nil {
		pw.print(true)
		fmt.Println()
		return err
	}
	pw.print(true)
	fmt.Println()
	if err := out.Sync(); err != nil {
		return err
	}
	return nil
}

type progress struct {
	total   int64
	done    int64
	started time.Time
	last    time.Time
}

func (p *progress) Write(b []byte) (int, error) {
	p.done += int64(len(b))
	now := time.Now()
	if now.Sub(p.last) >= 120*time.Millisecond {
		p.last = now
		p.print(false)
	}
	return len(b), nil
}

func (p *progress) print(final bool) {
	elapsed := time.Since(p.started).Seconds()
	speed := 0.0
	if elapsed > 0 {
		speed = float64(p.done) / elapsed / 1024 / 1024
	}
	pct := 100.0
	if p.total > 0 {
		pct = float64(p.done) * 100 / float64(p.total)
	}
	fmt.Printf("\r  %5.1f%%  %6.1f/%6.1f MB  %5.1f MB/s", pct,
		float64(p.done)/1024/1024, float64(p.total)/1024/1024, speed)
}

func replaceFile(target, part string) (string, error) {
	backup := ""
	if _, err := os.Stat(target); err == nil {
		stamp := time.Now().Format("20060102-150405")
		for i := 0; ; i++ {
			name := target + ".bak-" + stamp
			if i > 0 {
				name = fmt.Sprintf("%s.bak-%s-%d", target, stamp, i)
			}
			if _, err := os.Stat(name); errors.Is(err, os.ErrNotExist) {
				backup = name
				break
			}
		}
		if err := os.Rename(target, backup); err != nil {
			return "", fmt.Errorf("旧文件被占用，无法替换（请先退出游戏和登录器）：%w", err)
		}
	}
	if err := os.Rename(part, target); err != nil {
		if backup != "" {
			_ = os.Rename(backup, target)
		}
		return "", fmt.Errorf("写入新文件失败：%w", err)
	}
	if backup != "" {
		pruneBackups(target, 2)
	}
	return backup, nil
}

// 同一文件只保留最近 keep 份 .bak，避免多次更新把磁盘占满。
func pruneBackups(target string, keep int) {
	matches, err := filepath.Glob(target + ".bak-*")
	if err != nil || len(matches) <= keep {
		return
	}
	sort.Slice(matches, func(i, j int) bool {
		si, ei := os.Stat(matches[i])
		sj, ej := os.Stat(matches[j])
		if ei != nil || ej != nil {
			return matches[i] > matches[j]
		}
		return si.ModTime().After(sj.ModTime())
	})
	for _, old := range matches[keep:] {
		_ = os.Remove(old)
	}
}

func localDigest(p string) (int64, string, error) {
	f, err := os.Open(p)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return 0, "", err
	}
	h := md5.New()
	if _, err := io.CopyBuffer(h, f, make([]byte, 1<<20)); err != nil {
		return 0, "", err
	}
	return st.Size(), hex.EncodeToString(h.Sum(nil)), nil
}

func fileDigests(p string) (string, string, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", "", 0, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", "", 0, err
	}
	m := md5.New()
	s := sha256.New()
	if _, err := io.CopyBuffer(io.MultiWriter(m, s), f, make([]byte, 1<<20)); err != nil {
		return "", "", 0, err
	}
	return hex.EncodeToString(m.Sum(nil)), hex.EncodeToString(s.Sum(nil)), st.Size(), nil
}

func resolveURL(base, ref string) string {
	if strings.HasPrefix(ref, "http://") || strings.HasPrefix(ref, "https://") {
		return ref
	}
	return strings.TrimSuffix(base, "/") + "/" + strings.TrimPrefix(ref, "/")
}

// 只允许 HTTPS；本机回环地址放行，方便本地调试。
func requireHTTPS(raw string) error {
	l := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case strings.HasPrefix(l, "https://"):
		return nil
	case strings.HasPrefix(l, "http://127.0.0.1"), strings.HasPrefix(l, "http://localhost"), strings.HasPrefix(l, "http://[::1]"):
		return nil
	default:
		return fmt.Errorf("必须使用 HTTPS：%s", raw)
	}
}

func isHex(s string) bool {
	for _, r := range s {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

func short(s string) string {
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

func fail(format string, args ...any) {
	fmt.Printf("\n[错误] "+format+"\n", args...)
}