import { useEffect, useState } from "react";
import { fetchProviders, saveOnboarding, type ProvidersResponse } from "../api";
import { CheckIcon } from "./Icons";
import { ProviderEditor } from "./ProviderEditor";
import { useT } from "../i18n";

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface OnboardingProps {
  /** openSettings=true 时父组件在关闭引导后打开设置弹窗 */
  onFinish: (openSettings?: boolean) => void;
}

interface SavedInfo {
  id: string;
  fetched: number;
  warning?: string;
  builtin: boolean;
}

export function Onboarding({ onFinish }: OnboardingProps) {
  const tr = useT();
  const [step, setStep] = useState<"welcome" | "configure" | "done">("welcome");
  const [providersData, setProvidersData] = useState<ProvidersResponse | null>(null);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [quickId, setQuickId] = useState<string>("");
  const [editorKey, setEditorKey] = useState(0);
  const [saved, setSaved] = useState<SavedInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (step !== "configure" || providersData) return;
    let alive = true;
    setLoadingProviders(true);
    setLoadError(null);
    fetchProviders()
      .then((res) => {
        if (!alive) return;
        setProvidersData(res);
        const first = res.popular.find((id) => res.providers.some((p) => p.id === id)) ?? "";
        setQuickId(first);
      })
      .catch((e) => {
        if (alive) setLoadError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoadingProviders(false);
      });
    return () => {
      alive = false;
    };
  }, [step, providersData]);

  async function finish(patch: { completed?: boolean; skipped?: boolean }, openSettings = false) {
    setBusy(true);
    setError(null);
    try {
      await saveOnboarding(patch);
      onFinish(openSettings);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const popular = providersData?.popular ?? [];
  const quickProviders = popular
    .map((id) => providersData?.providers.find((p) => p.id === id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p));

  return (
    <div className="ob-backdrop" role="presentation">
      <div
        className="ob-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("欢迎使用 Pi Station")}
      >
        <div className="ob-steps" aria-hidden="true">
          <span className={`ob-step ${step === "welcome" ? "on" : ""}`}>{tr("1 欢迎")}</span>
          <span>→</span>
          <span className={`ob-step ${step === "configure" ? "on" : ""}`}>{tr("2 配置供应商")}</span>
          <span>→</span>
          <span className={`ob-step ${step === "done" ? "on" : ""}`}>{tr("3 完成")}</span>
        </div>

        {error && <div className="set-banner warn">{error}</div>}

        {step === "welcome" && (
          <>
            <div className="ob-hero">
              <span className="ob-kicker">{tr("首次运行引导")}</span>
              <h2 className="ob-title">{tr("欢迎使用 Pi Station")}</h2>
              <p className="ob-sub">
                {tr("Pi Station 是 pi 的可视化工作台。先用一两分钟配置一个模型供应商，就可以开始会话了。")}
              </p>
            </div>
            <div className="ob-features">
              <div className="ob-feature">
                <span className="ob-feature-title">{tr("使用 pi 内置供应商")}</span>
                <span className="ob-feature-desc">
                  {tr("Anthropic、OpenAI、Google、DeepSeek、OpenRouter 等，填写 API Key 或沿用环境变量，模型目录开箱即用。")}
                </span>
              </div>
              <div className="ob-feature">
                <span className="ob-feature-title">{tr("自定义兼容供应商")}</span>
                <span className="ob-feature-desc">
                  {tr("支持任意 OpenAI / Anthropic / Gemini 兼容中转或自建网关，保存时自动从 /models 拉取模型列表。")}
                </span>
              </div>
              <div className="ob-feature">
                <span className="ob-feature-title">{tr("模型与扩展管理")}</span>
                <span className="ob-feature-desc">
                  {tr("在「设置 → 模型」中开启/关闭模型、配置默认模型，也可以管理子代理、MCP、技能与插件。")}
                </span>
              </div>
              <div className="ob-feature">
                <span className="ob-feature-title">{tr("配置随时可改")}</span>
                <span className="ob-feature-desc">
                  {tr("所有供应商配置写入 ~/.pi/agent/models.json；API Key 不会回显到前端。")}
                </span>
              </div>
            </div>
            <div className="ob-foot">
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => setStep("configure")}
              >
                {tr("开始配置供应商")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void finish({ skipped: true }, false)}
              >
                {busy ? tr("保存中…") : tr("跳过引导")}
              </button>
              <span className="ob-foot-spacer" />
              <span className="pv-hint">{tr("跳过不会写入任何配置")}</span>
            </div>
          </>
        )}

        {step === "configure" && (
          <>
            <div className="ob-hero">
              <h2 className="ob-title">{tr("配置一个模型供应商")}</h2>
              <p className="ob-sub">
                {tr("选择常用内置供应商并填入 API Key，或切换到「自定义供应商」配置兼容服务。")}
              </p>
            </div>
            {loadingProviders && <div className="set-empty">{tr("正在读取供应商与模型目录…")}</div>}
            {loadError && (
              <div className="set-banner warn">
                {tr("读取供应商信息失败：{error}", { error: loadError })}
              </div>
            )}
            {providersData && (
              <>
                <div className="ob-quick">
                  <span className="pv-label">{tr("常用供应商")}</span>
                  <div className="ob-chips">
                    {quickProviders.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`ob-chip ${quickId === p.id ? "on" : ""}`}
                        onClick={() => {
                          setQuickId(p.id);
                          setEditorKey((k) => k + 1);
                        }}
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="ob-card">
                  <ProviderEditor
                    key={editorKey}
                    initial={null}
                    initialBuiltinId={quickId || undefined}
                    defaultMode="builtin"
                    providersData={providersData}
                    allowDelete={false}
                    onSaved={(id, result) => {
                      const p = providersData.providers.find((x) => x.id === id);
                      setSaved({ id, fetched: result.fetched, warning: result.warning, builtin: Boolean(p?.builtin) });
                      setStep("done");
                    }}
                  />
                </div>
              </>
            )}
            <div className="ob-foot">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setStep("welcome")}
              >
                {tr("返回")}
              </button>
              <span className="ob-foot-spacer" />
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void finish({ completed: true }, true)}
              >
                {tr("暂不配置，先去设置看看")}
              </button>
            </div>
          </>
        )}

        {step === "done" && saved && (
          <>
            <div className="ob-done">
              <div className="ob-done-title">
                <span className="ob-done-badge"><CheckIcon size={14} /></span>
                {tr("供应商「{id}」已保存", { id: saved.id })}
              </div>
              <p className="ob-sub">
                {tr("配置已写入 models.json。重启 RPC host 或新建会话后加载新模型。")}
                {saved.builtin
                  ? ` ${tr("内置模型目录可用；API Key 可在「设置 → 模型」中随时修改。")}`
                  : saved.fetched > 0
                    ? ` ${tr("已自动拉取 {n} 个模型。", { n: saved.fetched })}`
                    : ""}
              </p>
              {saved.warning && <div className="set-banner warn">{saved.warning}</div>}
              <div className="ob-feature">
                <span className="ob-feature-title">{tr("下一步")}</span>
                <span className="ob-feature-desc">
                  {tr("可以在「设置 → 模型」里添加更多供应商、拉取模型、关闭不需要的模型，或设置新会话的默认模型。")}
                </span>
              </div>
            </div>
            <div className="ob-foot">
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void finish({ completed: true }, true)}
              >
                {busy ? tr("保存中…") : tr("前往设置继续配置")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void finish({ completed: true }, false)}
              >
                {tr("开始使用")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
