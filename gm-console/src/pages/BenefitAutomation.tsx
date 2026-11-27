import { useCallback, useEffect, useState } from "react";
import { LoaderCircle, RefreshCw, Timer, UserPlus } from "lucide-react";
import { CheckBox, Field, Pill, type PageProps } from "../ui";

type IdleSettings = {
  revision: number;
  enabled: boolean;
  intervalMinutes: number;
  ceraPerTick: number;
  dailyCap: number;
};

type IdleStatus = {
  settings: IdleSettings;
  onlineAccounts?: number;
  todayAccounts: number;
  todayMinutes: number;
  todayCera: number;
  lastRunAt?: string;
  lastError?: string;
  tickerActive: boolean;
};

type SignupStatus = {
  revision: number;
  accountCera: number;
  characterGold: number;
  signups: number;
  signupCera: number;
};

async function readData<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin" });
  const body = await res.json();
  if (body?.error?.message) throw new Error(body.error.message);
  return body.data as T;
}

async function writeData<T>(path: string, payload: unknown): Promise<T> {
  const caps = await fetch("/api/v1/capabilities", { credentials: "same-origin" }).then((r) => r.json());
  const token = caps?.data?.csrfToken as string | undefined;
  if (!token) throw new Error("无法获取写入令牌，请重新登录");
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (body?.error?.message) throw new Error(body.error.message);
  return body.data as T;
}

function stamp(value?: string) {
  if (!value) return "尚未结算";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "尚未结算" : date.toLocaleString("zh-CN");
}

export function BenefitAutomation({ notify }: Pick<PageProps, "notify">) {
  const [idle, setIdle] = useState<IdleStatus | null>(null);
  const [signup, setSignup] = useState<SignupStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"idle" | "signup" | "">("");

  const [enabled, setEnabled] = useState(false);
  const [interval, setIntervalMinutes] = useState("10");
  const [cera, setCera] = useState("100");
  const [cap, setCap] = useState("1000");
  const [signupCera, setSignupCera] = useState("0");
  const [signupGold, setSignupGold] = useState("0");

  const load = useCallback(async () => {
    try {
      const [idleValue, signupValue] = await Promise.all([
        readData<IdleStatus>("/api/v1/benefits/idle"),
        readData<SignupStatus>("/api/v1/benefits/signup"),
      ]);
      setIdle(idleValue);
      setSignup(signupValue);
      setEnabled(idleValue.settings.enabled);
      setIntervalMinutes(String(idleValue.settings.intervalMinutes));
      setCera(String(idleValue.settings.ceraPerTick));
      setCap(String(idleValue.settings.dailyCap));
      setSignupCera(String(signupValue.accountCera));
      setSignupGold(String(signupValue.characterGold));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveIdle() {
    if (!idle) return;
    setBusy("idle");
    try {
      const data = await writeData<{ settings: IdleSettings }>("/api/v1/benefits/idle", {
        revision: idle.settings.revision,
        enabled,
        intervalMinutes: Number(interval),
        ceraPerTick: Number(cera),
        dailyCap: Number(cap),
      });
      notify(data.settings.enabled ? "泡点奖励已保存并启用" : "泡点奖励已保存（未启用）");
      setError("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function saveSignup() {
    if (!signup) return;
    setBusy("signup");
    try {
      await writeData("/api/v1/benefits/signup", {
        revision: signup.revision,
        accountCera: Number(signupCera),
        characterGold: Number(signupGold),
      });
      notify("注册增点已保存，之后注册的账号按新额度发放");
      setError("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="benefit-extras">
      <section className="glass content-panel">
        <div className="panel-heading">
          <h2>
            <Timer size={18} /> 泡点奖励
          </h2>
          <div className="benefit-heading-actions">
            <Pill tone={idle?.settings.enabled ? "green" : "neutral"}>
              {idle?.settings.enabled ? "已启用" : "未启用"}
            </Pill>
            <button className="ghost" onClick={() => void load()} disabled={busy !== ""}>
              <RefreshCw size={15} /> 刷新
            </button>
          </div>
        </div>
        <div className="form-section">
          <div className="field-grid">
            <Field label="启用泡点">
              <span className="checkline">
                <CheckBox label="启用泡点奖励" checked={enabled} onChange={() => setEnabled(!enabled)} />
                {enabled ? "在线即累计" : "暂停累计与发放"}
              </span>
            </Field>
            <Field label="结算间隔（分钟）" hint="每累计这么多在线时间发一次">
              <input type="number" min="1" max="1440" value={interval} onChange={(e) => setIntervalMinutes(e.target.value)} />
            </Field>
            <Field label="每次发放点券" hint="直接存入账号点券余额">
              <input type="number" min="1" max="2147483647" value={cera} onChange={(e) => setCera(e.target.value)} />
            </Field>
            <Field label="每日上限（点券）" hint="0 表示不限">
              <input type="number" min="0" max="2147483647" value={cap} onChange={(e) => setCap(e.target.value)} />
            </Field>
          </div>
          <p className="muted">
            按账号累计，同一账号多个角色在线只算一次；结算只统计在线时间，掉线或停机的时间不补发。
            当前在线账号 {idle?.onlineAccounts ?? "—"} 个，今日参与 {idle?.todayAccounts ?? 0} 个账号，
            已发 {idle?.todayCera ?? 0} 点券，最近结算 {stamp(idle?.lastRunAt)}。
          </p>
          {!idle?.tickerActive && idle && <p className="muted">结算进程未运行，保存设置后也不会自动发放，请检查网关服务。</p>}
          {idle?.lastError && <p role="alert">上次结算失败：{idle.lastError}</p>}
          <button className="primary" onClick={() => void saveIdle()} disabled={busy !== "" || !idle}>
            {busy === "idle" ? <LoaderCircle size={16} className="spin" /> : <Timer size={16} />}
            保存泡点设置
          </button>
        </div>
      </section>

      <section className="glass content-panel">
        <div className="panel-heading">
          <h2>
            <UserPlus size={18} /> 注册增点
          </h2>
          <div className="benefit-heading-actions">
            <Pill tone={signup && signup.accountCera > 0 ? "green" : "neutral"}>
              {signup && signup.accountCera > 0 ? `每个账号 ${signup.accountCera} 点券` : "未设置点券"}
            </Pill>
            <button className="ghost" onClick={() => void load()} disabled={busy !== ""}>
              <RefreshCw size={15} /> 刷新
            </button>
          </div>
        </div>
        <div className="form-section">
          <div className="field-grid">
            <Field label="注册赠送点券" hint="注册时快照，角色首次创建时到账">
              <input type="number" min="0" max="2147483647" value={signupCera} onChange={(e) => setSignupCera(e.target.value)} />
            </Field>
            <Field label="首次创建角色赠送金币" hint="发到该角色身上，0 表示关闭">
              <input type="number" min="0" max="2147483647" value={signupGold} onChange={(e) => setSignupGold(e.target.value)} />
            </Field>
          </div>
          <p className="muted">
            已登记新账号 {signup?.signups ?? 0} 个，累计发放 {signup?.signupCera ?? 0} 点券。
            修改额度只影响之后注册的账号；已注册账号仍按注册时的额度结算，不会补差。
          </p>
          <button className="primary" onClick={() => void saveSignup()} disabled={busy !== "" || !signup}>
            {busy === "signup" ? <LoaderCircle size={16} className="spin" /> : <UserPlus size={16} />}
            保存注册增点
          </button>
        </div>
      </section>

      {error && (
        <p className="benefit-extras-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
