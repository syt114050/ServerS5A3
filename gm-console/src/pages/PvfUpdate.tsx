import { useCallback, useEffect, useRef, useState } from "react";
import { FileUp, Link2, LoaderCircle, PackageOpen, RefreshCw, ShieldAlert } from "lucide-react";
import type { PageProps } from "../ui";

type DeployState = {
  phase: string;
  status: string;
  progress: number;
  message: string;
  sha256: string;
  size: number;
  previousSha256: string;
  previousSize: number;
  logPath: string;
  backupDir: string;
  startedAt: string;
  updatedAt: string;
};

type Status = {
  enabled: boolean;
  currentSha256: string;
  currentSize?: number;
  rebuildPending: boolean;
  deploy?: DeployState;
};

type SyncStatus = {
  enabled: boolean;
  busy?: boolean;
  sync?: DeployState;
};

const PHASE_LABEL: Record<string, string> = {
  queued: "排队中",
  verify: "校验文件",
  backup: "备份当前版本",
  replace: "替换 PVF",
  config: "更新配置摘要",
  "index-pvf": "重建 PVF 索引",
  "index-items": "重建物品索引",
  "index-quests": "重建任务索引",
  "launcher-sync": "同步登录器链",
  stage: "写入分发文件",
  apply: "更新分发清单",
  restart: "重启服务",
  failed: "失败",
  done: "完成",
};

function short(hash?: string) {
  return hash ? `${hash.slice(0, 12)}…` : "—";
}

function mb(bytes?: number) {
  if (!bytes) return "—";
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function PvfUpdate({ notify }: PageProps) {
  const [status, setStatus] = useState<Status | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [uploaded, setUploaded] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/pvf/deploy", { credentials: "same-origin" });
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      setStatus(body.data as Status);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const loadSync = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/pvf/launcher-sync", { credentials: "same-origin" });
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      setSyncStatus(body.data as SyncStatus);
    } catch {
      // 同步接口不可用时不打扰主流程。
    }
  }, []);

  useEffect(() => {
    void load();
    void loadSync();
  }, [load, loadSync]);

  const running = !!status?.deploy && status.deploy.status === "running";
  const syncRunning = !!syncStatus?.busy;

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [running, load]);

  useEffect(() => {
    if (!syncRunning) return;
    const timer = setInterval(() => void loadSync(), 3000);
    return () => clearInterval(timer);
  }, [syncRunning, loadSync]);

  async function syncLauncher() {
    setSyncing(true);
    try {
      const caps = await fetch("/api/v1/capabilities", { credentials: "same-origin" }).then(r => r.json());
      const token = caps?.data?.csrfToken as string | undefined;
      if (!token) throw new Error("无法获取写入令牌，请重新登录");
      const res = await fetch("/api/v1/pvf/launcher-sync", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: "{}",
      });
      const body = await res.json();
      if (!res.ok || body.error) throw new Error(body?.error?.message ?? `同步失败（${res.status}）`);
      notify("已开始同步登录器链");
      await loadSync();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  async function upload() {
    if (!file) return;
    setBusy(true);
    setUploaded(0);
    try {
      const caps = await fetch("/api/v1/capabilities", { credentials: "same-origin" }).then(r => r.json());
      const token = caps?.data?.csrfToken as string | undefined;
      if (!token) throw new Error("无法获取写入令牌，请重新登录");
      const form = new FormData();
      form.append("file", file);
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/api/v1/pvf/upload");
        xhr.withCredentials = true;
        xhr.setRequestHeader("X-CSRF-Token", token);
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) setUploaded(e.loaded / e.total);
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else {
            let message = `上传失败（${xhr.status}）`;
            try {
              const body = JSON.parse(xhr.responseText);
              if (body?.error?.message) message = body.error.message;
            } catch {
              /* 保持状态码提示 */
            }
            reject(new Error(message));
          }
        };
        xhr.onerror = () => reject(new Error("上传中断，请重试"));
        xhr.send(form);
      });
      notify("PVF 已上传，开始部署");
      setFile(null);
      if (input.current) input.current.value = "";
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const deploy = status?.deploy;
  return (
    <div className="pvf-layout">
      <section className="glass content-panel">
        <div className="panel-heading">
          <h2>
            <PackageOpen size={18} /> 当前版本
          </h2>
          <button className="ghost" onClick={() => void load()} disabled={busy}>
            <RefreshCw size={16} /> 刷新
          </button>
        </div>
        <div className="form-section">
          <p>
            摘要 <code>{short(status?.currentSha256)}</code> · 大小 {mb(status?.currentSize)}
          </p>
          <p className="muted">
            上传后会先备份当前 PVF，再替换服务端与 GM 使用的副本、更新配置里的摘要，
            然后重建 PVF、物品与任务索引（约 20–40 分钟），最后重启游戏与 GM 服务。
          </p>
          {!status?.enabled && (
            <p className="muted">
              <ShieldAlert size={16} /> 当前服务未启用部署脚本，上传接口不可用。
            </p>
          )}
        </div>
      </section>

      <section className="glass content-panel">
        <div className="panel-heading">
          <h2>
            <FileUp size={18} /> 上传新 PVF
          </h2>
        </div>
        <div className="form-section">
          <input
            ref={input}
            type="file"
            accept=".pvf"
            disabled={busy || running || !status?.enabled}
            onChange={e => setFile(e.target.files?.[0] ?? null)}
          />
          <button className="primary" onClick={() => void upload()} disabled={!file || busy || running || !status?.enabled}>
            {busy ? <LoaderCircle size={16} className="spin" /> : <FileUp size={16} />}
            上传并部署
          </button>
          {busy && (
            <p className="muted">
              正在上传 {file?.name ?? ""} · {Math.round(uploaded * 100)}%
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      </section>

      {deploy && (
        <section className="glass content-panel">
          <div className="panel-heading">
            <h2>
              {deploy.status === "running" ? <LoaderCircle size={18} className="spin" /> : <PackageOpen size={18} />}
              部署状态
            </h2>
          </div>
          <div className="form-section">
            <p>
              {PHASE_LABEL[deploy.phase] ?? deploy.phase} · {deploy.progress}%
            </p>
            <progress max={100} value={deploy.progress} style={{ width: "100%" }} />
            <p className="muted">{deploy.message}</p>
            <p className="muted">
              目标 {short(deploy.sha256)} · 原版本 {short(deploy.previousSha256)} · 更新于{" "}
              {deploy.updatedAt ? new Date(deploy.updatedAt).toLocaleString("zh-CN") : "—"}
            </p>
            {deploy.backupDir && <p className="muted">备份目录 {deploy.backupDir}</p>}
            {deploy.logPath && <p className="muted">部署日志 {deploy.logPath}</p>}
          </div>
        </section>
      )}

      <section className="glass content-panel">
        <div className="panel-heading">
          <h2>
            <Link2 size={18} /> 登录器链同步
          </h2>
          <button className="ghost" onClick={() => void loadSync()} disabled={syncing}>
            <RefreshCw size={16} /> 刷新
          </button>
        </div>
        <div className="form-section">
          <p className="muted">
            部署 PVF 时，流程末尾会自动把登录器分发链推进到新版本（客户端下载清单、版本号与序号一并更新），
            上传后无需再手动操作。此按钮用于部署日志提示同步失败时重试，或手工替换 DNF.exe 后补推一次。
          </p>
          {!syncStatus?.enabled && (
            <p className="muted">
              <ShieldAlert size={16} /> 当前服务未启用同步脚本，此功能不可用。
            </p>
          )}
          <button className="primary" onClick={() => void syncLauncher()} disabled={syncing || syncRunning || !syncStatus?.enabled}>
            {syncing || syncRunning ? <LoaderCircle size={16} className="spin" /> : <Link2 size={16} />}
            重新同步登录器链
          </button>
          {syncStatus?.sync && (
            <div className="form-section">
              <p>
                {PHASE_LABEL[syncStatus.sync.phase] ?? syncStatus.sync.phase} · {syncStatus.sync.progress}%
              </p>
              <p className="muted">{syncStatus.sync.message}</p>
              {syncStatus.sync.sha256 && (
                <p className="muted">
                  目标 {short(syncStatus.sync.sha256)} · 更新于{" "}
                  {syncStatus.sync.updatedAt ? new Date(syncStatus.sync.updatedAt).toLocaleString("zh-CN") : "—"}
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
