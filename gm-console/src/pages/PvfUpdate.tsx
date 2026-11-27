import { useCallback, useEffect, useRef, useState } from "react";
import { FileUp, LoaderCircle, PackageOpen, RefreshCw, ShieldAlert } from "lucide-react";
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

const PHASE_LABEL: Record<string, string> = {
  queued: "排队中",
  verify: "校验文件",
  backup: "备份当前版本",
  replace: "替换 PVF",
  config: "更新配置摘要",
  "index-pvf": "重建 PVF 索引",
  "index-items": "重建物品索引",
  "index-quests": "重建任务索引",
  "index-skipped": "跳过索引重建",
  restart: "重启服务",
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
  const [error, setError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [rebuild, setRebuild] = useState(false);
  const [busy, setBusy] = useState(false);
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

  useEffect(() => {
    void load();
  }, [load]);

  const running = !!status?.deploy && status.deploy.status === "running";

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [running, load]);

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
      form.append("rebuildIndex", rebuild ? "true" : "false");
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
            上传后会先备份当前 PVF，再替换服务端与 GM 使用的副本，并更新配置里的摘要。
            {rebuild ? "本次将重建索引，约需 20 分钟。" : "本次复用现有索引缓存，通常 1 分钟内完成。"}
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
          <label className="checkline">
            <input
              className="checkbox"
              type="checkbox"
              role="switch"
              checked={rebuild}
              disabled={busy || running}
              onChange={e => setRebuild(e.target.checked)}
            />
            同时重建物品与任务索引（约 20 分钟）
          </label>
          <p className="muted">
            不勾选时沿用现有 GM 索引缓存，适合只改文本、界面或少量数据的更新；
            涉及新增物品、改名或大量结构变化时建议勾选重建。
          </p>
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
    </div>
  );
}
