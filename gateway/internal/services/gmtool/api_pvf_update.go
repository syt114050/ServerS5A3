package gmtool

// 本文件实现 GM 面板的「PVF 更新」：上传候选 PVF 并交给 root 部署脚本执行。
//
//	GET  /api/v1/pvf/deploy  读取当前版本与最近一次部署状态
//	POST /api/v1/pvf/upload  上传候选 PVF（multipart: file）
//
// ---------------------------------------------------------------------------
// 边界
// ---------------------------------------------------------------------------
// 1. GM 服务以 purple 用户运行，不能直接写 /data/assets 或重启系统服务；
//    因此所有落盘动作交给固定的 root 脚本 /opt/purplemagic/bin/pvf-deploy，
//    本文件只做「接收文件 + 计算摘要 + 触发脚本 + 读状态」。
// 2. 脚本路径、暂存目录、状态文件都由配置给出；任一为空则本组路由不启用，
//    避免在未安装脚本的部署上暴露一个必定失败的上传口。
// 3. 上传接口在 v1Routes 里单独放宽超时（见 api_v1.go），因为 PVF 约 128MB，
//    不能用普通写接口的 8 秒预算。
// 4. 索引必须随 PVF 一起重建：pvf.bin 与 items.json 都记着 PVF 的来源摘要，
//    换了 PVF 却沿用旧索引会让 GM 启动时校验失败，所以上传即重建，不接受跳过。

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

const (
	pvfUploadLimit  = 512 << 20 // 与脚本上限一致
	pvfUploadMemory = 8 << 20
)

type pvfDeployState struct {
	Phase          string `json:"phase"`
	Status         string `json:"status"`
	Progress       int    `json:"progress"`
	Message        string `json:"message"`
	SHA256         string `json:"sha256"`
	Size           int64  `json:"size"`
	PreviousSHA256 string `json:"previousSha256"`
	PreviousSize   int64  `json:"previousSize"`
	LogPath        string `json:"logPath"`
	BackupDir      string `json:"backupDir"`
	StartedAt      string `json:"startedAt"`
	UpdatedAt      string `json:"updatedAt"`
}

type pvfDeployStatus struct {
	Enabled        bool            `json:"enabled"`
	CurrentSHA256  string          `json:"currentSha256"`
	CurrentSize    int64           `json:"currentSize,omitempty"`
	RebuildPending bool            `json:"rebuildPending"`
	Deploy         *pvfDeployState `json:"deploy,omitempty"`
}

// v1PVFDeployStatus 返回配置里的当前 PVF 身份与最近一次部署状态。
func (s *Server) v1PVFDeployStatus(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		v1Fail(w, r, 400, "invalid_query", "PVF 部署状态查询参数无效", false)
		return
	}
	out := pvfDeployStatus{Enabled: s.cfg.PVFDeployScript != "", CurrentSHA256: s.cfg.PVFSHA256}
	if s.cfg.PVFPath != "" {
		if info, err := os.Stat(s.cfg.PVFPath); err == nil {
			out.CurrentSize = info.Size()
		}
	}
	if s.cfg.PVFDeployStatePath != "" {
		if raw, err := os.ReadFile(s.cfg.PVFDeployStatePath); err == nil {
			var state pvfDeployState
			if json.Unmarshal(raw, &state) == nil && state.Phase != "" {
				out.Deploy = &state
				out.RebuildPending = state.Status == "running" || state.Phase == "queued"
			}
		}
	}
	v1Reply(w, r, 200, v1Envelope{Data: out})
}

// v1PVFUpload 接收候选 PVF，落盘到暂存目录后交给 root 脚本异步部署。
func (s *Server) v1PVFUpload(w http.ResponseWriter, r *http.Request) {
	if s.cfg.PVFDeployScript == "" || s.cfg.PVFStagingDir == "" {
		v1Fail(w, r, 503, "pvf_deploy_unavailable", "当前服务未安装 PVF 部署脚本", false)
		return
	}
	if state := s.readPVFDeployState(); state != nil && (state.Status == "running" || state.Phase == "queued") {
		v1Fail(w, r, 409, "pvf_deploy_busy", "已有 PVF 部署正在进行，请等待完成", true)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, pvfUploadLimit+pvfUploadMemory)
	if err := r.ParseMultipartForm(pvfUploadMemory); err != nil {
		v1Fail(w, r, 400, "invalid_upload", "上传内容无效或超过 512MB", false)
		return
	}
	defer func() { _ = r.MultipartForm.RemoveAll() }()

	file, header, err := r.FormFile("file")
	if err != nil {
		v1Fail(w, r, 400, "missing_file", "请选择要上传的 PVF 文件", false)
		return
	}
	defer file.Close()
	if header.Size > 0 && header.Size > pvfUploadLimit {
		v1Fail(w, r, 400, "file_too_large", "PVF 超过 512MB", false)
		return
	}
	if err := os.MkdirAll(s.cfg.PVFStagingDir, 0o750); err != nil {
		v1Fail(w, r, 503, "pvf_staging_unavailable", "暂存目录不可写", false)
		return
	}

	name := fmt.Sprintf("upload-%s.pvf", time.Now().Format("20060102-150405"))
	path := filepath.Join(s.cfg.PVFStagingDir, name)
	dst, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o640)
	if err != nil {
		v1Fail(w, r, 503, "pvf_staging_unavailable", "暂存文件创建失败", false)
		return
	}
	digest := sha256.New()
	size, copyErr := io.Copy(io.MultiWriter(dst, digest), file)
	closeErr := dst.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(path)
		v1Fail(w, r, 400, "upload_interrupted", "上传中断，请重试", true)
		return
	}
	if size < 20_000_000 || size > pvfUploadLimit {
		_ = os.Remove(path)
		v1Fail(w, r, 400, "invalid_pvf", "文件大小不像完整 PVF（需 20MB–512MB）", false)
		return
	}
	sum := hex.EncodeToString(digest.Sum(nil))

	// 索引与 PVF 强绑定：pvf.bin 记录来源摘要、items.json 记录来源校验值，
	// 换了 PVF 却不重建，GM 启动时会在 OpenDisk 与物品索引加载处校验失败、
	// 直接退出。因此这里不再提供「跳过索引」的选项，一律重建。
	rebuild := true
	args := []string{"-n", s.cfg.PVFDeployScript, path, sum, "--rebuild-index"}
	if err := s.writePVFQueued(sum, size, rebuild); err != nil {
		s.cfg.Logger("pvf deploy state write failed: %v", err)
	}
	cmd := exec.Command("sudo", args...)
	if err := cmd.Start(); err != nil {
		_ = os.Remove(path)
		v1Fail(w, r, 503, "pvf_deploy_failed", "无法启动部署脚本："+err.Error(), true)
		return
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			s.cfg.Logger("pvf deploy exited: %v", err)
		}
	}()

	v1Reply(w, r, 202, v1Envelope{Data: map[string]any{
		"sha256":       sum,
		"size":         size,
		"fileName":     header.Filename,
		"rebuildIndex": rebuild,
		"message":      "已开始部署，请等待状态更新",
	}})
}

// v1LauncherSyncStatus 返回「登录器链同步」是否可用，以及最近一次同步结果。
// 结果由 root 脚本写入一个独立状态文件，字段与 PVF 部署状态同构。
func (s *Server) v1LauncherSyncStatus(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		v1Fail(w, r, 400, "invalid_query", "同步状态查询参数无效", false)
		return
	}
	out := map[string]any{"enabled": s.cfg.LauncherSyncScript != ""}
	if s.cfg.LauncherSyncStatePath != "" {
		if raw, err := os.ReadFile(s.cfg.LauncherSyncStatePath); err == nil {
			var st pvfDeployState
			if json.Unmarshal(raw, &st) == nil && st.Phase != "" {
				out["sync"] = &st
				out["busy"] = st.Status == "running" || st.Phase == "queued"
			}
		}
	}
	v1Reply(w, r, 200, v1Envelope{Data: out})
}

// v1LauncherSync 触发「同步登录器链」：把登录器分发链推进到游戏端正在运行的
// PVF/EXE。委托 root 脚本 launcher-sync 执行，本接口只负责校验与触发。
func (s *Server) v1LauncherSync(w http.ResponseWriter, r *http.Request) {
	if s.cfg.LauncherSyncScript == "" {
		v1Fail(w, r, 503, "launcher_sync_unavailable", "当前服务未安装登录器链同步脚本", false)
		return
	}
	if state := s.readLauncherSyncState(); state != nil && (state.Status == "running" || state.Phase == "queued") {
		v1Fail(w, r, 409, "launcher_sync_busy", "已有同步正在进行，请等待完成", true)
		return
	}
	// 可选显式覆盖：不传则脚本按游戏端实际文件自动计算。
	var input struct {
		PvfSHA256 string `json:"pvfSha256"`
		ExeSHA256 string `json:"exeSha256"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&input)

	args := []string{"-n", s.cfg.LauncherSyncScript}
	if input.PvfSHA256 != "" {
		args = append(args, "--pvf-sha", input.PvfSHA256)
	}
	if input.ExeSHA256 != "" {
		args = append(args, "--exe-sha", input.ExeSHA256)
	}
	if err := s.writeLauncherSyncQueued(); err != nil {
		s.cfg.Logger("launcher sync state write failed: %v", err)
	}
	cmd := exec.Command("sudo", args...)
	if err := cmd.Start(); err != nil {
		v1Fail(w, r, 503, "launcher_sync_failed", "无法启动同步脚本："+err.Error(), true)
		return
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			s.cfg.Logger("launcher sync exited: %v", err)
		}
	}()
	v1Reply(w, r, 202, v1Envelope{Data: map[string]any{
		"message": "已开始同步登录器链，请等待完成",
	}})
}

func (s *Server) readLauncherSyncState() *pvfDeployState {
	if s.cfg.LauncherSyncStatePath == "" {
		return nil
	}
	raw, err := os.ReadFile(s.cfg.LauncherSyncStatePath)
	if err != nil {
		return nil
	}
	var state pvfDeployState
	if json.Unmarshal(raw, &state) != nil || state.Phase == "" {
		return nil
	}
	return &state
}

func (s *Server) writeLauncherSyncQueued() error {
	if s.cfg.LauncherSyncStatePath == "" {
		return nil
	}
	now := time.Now().Format(time.RFC3339)
	state := pvfDeployState{Phase: "queued", Status: "running", Progress: 0,
		Message: "已排队，等待同步脚本接管", StartedAt: now, UpdatedAt: now}
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return os.WriteFile(s.cfg.LauncherSyncStatePath, raw, 0o640)
}

func (s *Server) readPVFDeployState() *pvfDeployState {
	if s.cfg.PVFDeployStatePath == "" {
		return nil
	}
	raw, err := os.ReadFile(s.cfg.PVFDeployStatePath)
	if err != nil {
		return nil
	}
	var state pvfDeployState
	if json.Unmarshal(raw, &state) != nil || state.Phase == "" {
		return nil
	}
	return &state
}

// writePVFQueued 在脚本接管前先写一条排队状态，避免前端读到上一次的完成记录。
func (s *Server) writePVFQueued(sum string, size int64, rebuild bool) error {
	if s.cfg.PVFDeployStatePath == "" {
		return nil
	}
	message := "已排队，等待部署脚本接管"
	if !rebuild {
		message = "已排队，将复用现有 GM 缓存"
	}
	now := time.Now().Format(time.RFC3339)
	state := pvfDeployState{
		Phase: "queued", Status: "running", Progress: 0, Message: message,
		SHA256: sum, Size: size, PreviousSHA256: s.cfg.PVFSHA256,
		StartedAt: now, UpdatedAt: now,
	}
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	// 状态文件位于 /data 根目录，GM 账号只有文件写权限、没有目录写权限，
	// 因此不能用「临时文件 + rename」；直接覆盖这一个 KB 级文件即可。
	return os.WriteFile(s.cfg.PVFDeployStatePath, raw, 0o640)
}
