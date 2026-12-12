/**
 * Conversation popup footer: one anchor, two manual buttons.
 *
 * The native context popup gets a footer holding both manual paths, so the fold
 * is not a separate control with its own placement and its own confirmation:
 *
 *   [ 手动模型压缩 ]      ← model path (existing behaviour, unchanged)
 *   [ 手动机械压缩 ]      ← local fold: no model, no tokens
 *
 * The native context ring keeps its pressure meter and its status animation, but
 * the long-press shortcut is gone: a 650 ms hold used to fire the model path from
 * a control whose whole job is showing the context breakdown, which is not a
 * gesture anyone could discover and it bypassed the fold's confirmation step.
 * The ring now only opens the panel, as it does natively.
 */

const PACKAGE = "dsh-compact-manager";
const ENDPOINT = "/api/dsh-compact-manager/v1";
/** How long an armed confirmation stays armed before it decays back to idle. */
const ARM_MS = 4000;

const h = React.createElement;

/** JSON helper over the plugin's own HTTP route. */
async function api(params = "", data, signal) {
  const response = await fetch(ENDPOINT + params, {
    credentials: "same-origin",
    signal,
    ...(data ? {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    } : {})
  });
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`压缩服务暂未就绪（HTTP ${response.status}），请稍后重试。`);
  }
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}

// ---------------------------------------------------------------------------
// Conversation popup
// ---------------------------------------------------------------------------

/**
 * Zero-layout anchor that scopes the native ring gesture, its status animation
 * and the popup footer. The ring, the meter and the footer are all owned by the
 * harness DOM, so this component keeps a portal target instead of rendering the
 * popup itself.
 */
function PopupBridge({ sessionId }) {
  const [locale] = useLocale();
  const anchor = React.useRef(null);
  const [footer, setFooter] = React.useState(null);
  const [state, setState] = React.useState(undefined);
  const [error, setError] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const posting = React.useRef(false);
  const act = React.useRef(async () => {});
  const latest = React.useRef(undefined);
  const syncMeter = React.useRef(() => {});

  React.useEffect(() => {
    const abort = new AbortController();
    let timer;
    let revision = 0;
    let connectionError = "";
    setState(undefined);
    latest.current = undefined;
    setError("");
    setSending(false);
    posting.current = false;
    const update = (value) => {
      latest.current = value;
      setState(value);
      syncMeter.current();
    };
    act.current = async (action) => {
      if (posting.current || abort.signal.aborted) return;
      posting.current = true;
      revision++;
      setSending(true);
      setError("");
      syncMeter.current();
      try {
        const value = await api("", { action, sessionId }, abort.signal);
        // POST acknowledges a job without remeasuring context. Keep the last
        // same-session reading until GET replaces it, avoiding an 8M flash.
        if (!abort.signal.aborted) update({ ...value, context: value.context ?? latest.current?.context });
      } catch (error) {
        if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!abort.signal.aborted) {
          posting.current = false;
          revision++;
          setSending(false);
          syncMeter.current();
        }
      }
    };
    const poll = async () => {
      const started = revision;
      try {
        const value = await api(`?sessionId=${encodeURIComponent(sessionId)}`, undefined, abort.signal);
        if (!abort.signal.aborted && started === revision && !posting.current) {
          update(value);
          const previous = connectionError;
          setError((current) => (current === previous ? "" : current));
          connectionError = "";
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          connectionError = error instanceof Error ? error.message : String(error);
          setError(connectionError);
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
      act.current = async () => {};
    };
  }, [sessionId]);

  React.useEffect(() => {
    const root = anchor.current && contextRoot(anchor.current);
    if (!root) return;
    let owned = null;
    let observedPanel;
    const meter = new MeterBridge();
    let control;
    const observeOptions = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "aria-label", "aria-describedby", "stroke-dasharray", "style"]
    };
    const sync = () => {
      const ring = contextRing(root);
      const panel = contextPanel(ring);
      if (panel !== observedPanel) {
        panelObserver.disconnect();
        observedPanel = panel;
        if (panel) panelObserver.observe(panel, observeOptions);
      }
      meter.apply(ring, latest.current?.context);
      if (control?.button !== ring) {
        control?.destroy();
        control = ring ? new RingControl(ring) : undefined;
      }
      control?.update(posting.current ? "sending" : latest.current?.job.phase ?? "idle");
      if (owned && owned.parentElement === panel) {
        // The optional breakdown can arrive after the portal footer. React
        // appends its new rows last; keep our action beneath those native rows.
        if (panel && panel.lastElementChild !== owned) panel.append(owned);
        return;
      }
      owned?.remove();
      owned = null;
      if (panel && !panel.querySelector("[data-compact-saviour]")) {
        owned = document.createElement("div");
        owned.dataset.compactSaviour = "footer";
        owned.className = "dsh-cs-footer";
        panel.append(owned);
      }
      setFooter(owned);
    };
    const observer = new MutationObserver(sync);
    const panelObserver = new MutationObserver(sync);
    const portals = new MutationObserver(sync);
    observer.observe(root, observeOptions);
    // Only direct body children, not the streaming transcript subtree.
    portals.observe(root.ownerDocument.body, { childList: true });
    syncMeter.current = sync;
    sync();
    return () => {
      syncMeter.current = () => {};
      observer.disconnect();
      portals.disconnect();
      panelObserver.disconnect();
      control?.destroy();
      meter.restore();
      owned?.remove();
    };
  }, [sessionId]);

  return h(React.Fragment, null,
    h("span", { ref: anchor, style: { display: "none" }, "aria-hidden": "true" }),
    footer ? react_dom.createPortal(
      h(CompactFooter, { state, sending, error, act: (action) => act.current(action) }),
      footer
    ) : null
  );
}

/**
 * The two manual buttons and the job status.
 *
 * Both buttons read the same `job` shape from the Host; they differ only in the
 * action they post and the copy they show, so one component renders both instead
 * of duplicating the progress/error/label logic.
 */
function CompactFooter({ state, sending, error, act }) {
  const job = state?.job;
  const active = job?.phase === "queued" || job?.phase === "running";
  const current = job?.current;
  const busy = sending || active;
  const running = !sending && job?.phase === "running";
  const stage = job?.message.includes(tr("合并摘要")) ? "merge" : "compress";
  const mechanical = typeof job?.message === "string" && job.message.includes(tr("折页"));
  const engine = state?.engine;
  // The rotating waiting copy narrates a model call. A fold is a local rewrite
  // with no stages to report, so cycling phrases over it would promise progress
  // that is not happening; it keeps the static label and the shimmer only.
  const animating = running && !mechanical;
  const label = sending
    ? tr("正在提交")
    : job?.phase === "queued"
      ? tr("等待当前步骤结束")
      : job?.phase === "running"
        ? mechanical
          ? tr("正在折页")
          : stage === "merge" ? tr("正在合并摘要") : tr("正在压缩")
        : tr("手动模型压缩");
  const progress = !sending && job?.phase === "running" && Number.isInteger(job.completed) && Number.isInteger(job.total)
    && job.total > 1 && job.completed >= 0 && job.completed <= job.total
    ? { done: job.completed, total: job.total }
    : null;
  const noModel = state && !state.config?.model;

  // The fold discards detail irreversibly, so it can require a second click. The
  // arming resets on its own: an armed button left alone must not stay primed for
  // a click the user has forgotten about.
  const [armed, setArmed] = React.useState(false);
  const confirmFold = state?.config?.confirmFold !== false;
  const armedAt = React.useRef(0);
  React.useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  // A new job (or a different session's state) disarms the pending confirmation.
  React.useEffect(() => { setArmed(false); }, [job?.phase]);
  const foldLabel = armed ? tr("再点一次确认折页") : busy && mechanical ? tr("正在折页") : tr("手动机械压缩");
  const onFold = () => {
    if (sending || active) return;
    if (confirmFold && !armed) {
      armedAt.current = Date.now();
      setArmed(true);
      return;
    }
    setArmed(false);
    void act("mechanical");
  };

  return h("div", { className: "dsh-cs-content", "data-phase": sending ? "sending" : job?.phase ?? "idle" },
    h("button", {
      className: "dsh-cs-button dsh-cs-primary dsh-cs-compact",
      type: "button",
      "aria-label": progress ? `${label} ${progress.done}/${progress.total}` : label,
      disabled: sending || !state?.available || active,
      "data-progress": progress ? "1" : undefined,
      onClick: () => void act("configured")
    },
      progress ? h("span", {
        className: "dsh-cs-bar",
        "aria-hidden": "true",
        style: { "--dsh-cs-fill": `${Math.round((progress.done / progress.total) * 100)}%` }
      }) : null,
      h("span", { className: "dsh-cs-button-status", "aria-hidden": "true" },
        animating ? h(WaitingCopy, { key: stage, stage }) : h("span", { className: "dsh-cs-label" }, label + (busy ? "…" : "")),
        progress ? h("span", { className: "dsh-cs-progress" }, ` ${progress.done}/${progress.total}`) : null
      ),
      h("span", { className: "dsh-cs-sr-status", role: "status", "aria-live": "polite", "aria-atomic": "true" },
        label + (progress ? ` ${progress.done}/${progress.total}` : ""))
    ),
    // Second manual action: local mechanical fold. It is deliberately available
    // even when no model is configured, because that is exactly the case where a
    // local fold is the only way to shrink history at all.
    h("button", {
      className: "dsh-cs-button dsh-cs-compact dsh-cs-ledger",
      type: "button",
      "aria-label": foldLabel,
      disabled: sending || active,
      "data-armed": armed ? "1" : undefined,
      // Marks this button as the job that is running, so the stylesheet can tint
      // it without also lighting up the model button.
      "data-fold": mechanical && job?.phase === "running" ? "1" : undefined,
      title: armed
        ? tr("再点一次把旧历史换成短卡，不可恢复")
        : tr("机械折页：把旧历史换成短卡，不调模型，不花 token") + (confirmFold ? tr("（需再点一次确认）") : ""),
      onClick: onFold
    },
      h("span", { className: "dsh-cs-button-status", "aria-hidden": "true" },
        h("span", { className: "dsh-cs-label" }, foldLabel)
      ),
      h("span", { className: "dsh-cs-sr-status", role: "status", "aria-live": "polite" }, foldLabel)
    ),
    armed ? h("div", { className: "dsh-cs-status", role: "status" }, tr("这会把旧历史换成短卡，不可恢复。再点一次确认。")) : null,

    !busy && job?.message ? h("div", { className: "dsh-cs-status dsh-cs-job-status", role: "status" },
      h("span", null, job.message,
        job.phase === "done" && job.beforeTokens !== undefined && job.afterTokens !== undefined
          ? ` ${Math.round(job.beforeTokens / 1000)}K → ${Math.round(job.afterTokens / 1000)}K`
          : "")) : null,
    state?.context?.corrected ? h("div", { className: "dsh-cs-status" },
      state.context.reason === "invalid-usage"
        ? tr("已排除异常历史用量，当前按消息和工具估算。")
        : tr("已按新模型的上下文容量重新估算。")) : null,
    error ? h("div", { className: "dsh-cs-error", role: "alert" }, error) : null,
    // The model button names the model path, so it never folds and this warning is
    // about the *official* fallback that takes over when no model is configured.
    // The old condition also required `engine !== "ledger"`, but `engine` is
    // `chooseFor`'s answer — already `ledger` in exactly the case that needed the
    // warning — so it could never render.
    state && noModel
      ? h("div", { className: "dsh-cs-status" }, engine === "ledger"
          ? tr("未选择压缩模型，且压缩引擎为「机械」：自动压缩会做本地折页。上面的「手动模型压缩」仍会走官方摘要器。")
          : tr("未选择压缩模型：「手动模型压缩」会走官方摘要器（用当前对话的模型）。官方失败后没有救援模型可接手，届时会提示你选择压缩模型。"))
      : null,
    state && !state.available ? h("div", { className: "dsh-cs-status" }, tr("当前会话的 Compact 后端尚未就绪。")) : null,
    job?.phase === "failed" ? h("div", { className: "dsh-cs-actions" },
      h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("configured") }, tr("重试压缩模型")),
      current ? h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("current") },
        `本次使用 ${current.model} · ${current.reasoningEffort || tr("默认推理")}`) : null
    ) : null,
    active || job?.phase === "failed"
      ? h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("cancel") }, tr("取消"))
      : null
  );
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

/**
 * The compaction mark: DeepSeek Harness's own `IconCompactOutline`.
 *
 * Taken verbatim from `@deepseek-ai/dsh-client-ui-primitives` (`lib/index.js`,
 * `IconCompactOutlineArtwork`) rather than redrawn. Using the official artwork
 * means the settings title cannot drift from the rest of the app when the icon
 * set is revised, and it needs no style judgement: the 16-unit canvas, the 1-px
 * regular stroke, `currentColor` and the 0.35-opacity backing ring are all the
 * package's own choices.
 *
 * Two things to know about this glyph:
 *
 * 1. It is a progress ring — a faint full circle plus a three-quarter arc — not a
 *    schematic of squeezing. That is what the official icon looks like, and it
 *    reads as "work in progress", which is what a compaction is.
 * 2. It carries no `fill` parameter. The previous hand-drawn mark filled itself
 *    from the bottom to show how far a fold had got; the official artwork has no
 *    such notch, so progress is shown by the component's own animation instead.
 */
function FoldBoltIcon(props) {
  // The settings nav hands its icon slot a `size` (16 there); every other caller
  // draws it at the title size, so 16 stays the default.
  const size = props?.size ?? 16;
  return h("svg", {
    viewBox: "0 0 16 16",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true"
  },
    h("path", {
      opacity: 0.35,
      d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z"
    }),
    h("path", {
      d: "M8 1.5C8.85359 1.5 9.69883 1.66813 10.4874 1.99478C11.2761 2.32144 11.9926 2.80022 12.5962 3.40381C13.1998 4.00739 13.6786 4.72394 14.0052 5.51256C14.3319 6.30117 14.5 7.14641 14.5 8"
    })
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * One page for both halves.
 *
 * Tabs rather than a single long form: the two subsystems are independent (a
 * user may care only about the model, or only about ingress shaping), and the
 * saviour page was already a single screen that people learned. Splitting by
 * subsystem keeps both recognisable instead of interleaving thirteen fields.
 */
// UI locale is persisted independently from the plugin configuration.
const LOCALE_KEY = "dsh-compact-manager.locale";
function getLocale() {
  try { return localStorage.getItem(LOCALE_KEY) === "ru" ? "ru" : "en"; }
  catch { return "en"; }
}
let activeLocale = getLocale();
const localeSubscribers = new Set();
function setLocale(locale) {
  activeLocale = locale === "ru" ? "ru" : "en";
  try { localStorage.setItem(LOCALE_KEY, activeLocale); } catch {}
  for (const update of localeSubscribers) update(activeLocale);
}
function useLocale() {
  const [locale, setValue] = React.useState(activeLocale);
  React.useEffect(() => {
    const update = (value) => setValue(value);
    localeSubscribers.add(update);
    return () => localeSubscribers.delete(update);
  }, []);
  return [locale, setLocale];
}
const LOCALE_NAMES = { en: "English", ru: "Русский" };
const UI_TRANSLATIONS = {"en":{"合并摘要":"Merge summary","折页":"Fold history","正在提交":"Applying changes","等待当前步骤结束":"Waiting for the current step to finish","正在折页":"Folding history","正在合并摘要":"Merging summary","正在压缩":"Compacting","手动模型压缩":"Compact with model","再点一次确认折页":"Click again to confirm folding","手动机械压缩":"Fold history locally","压缩管理":"Compact Manager","正在读取设置…":"Loading settings…","测试中…":"Testing…","通过":"Passed","失败":"Failed","未知错误":"Unknown error","取消":"Cancel","已自动保存":"Saved automatically","未保存：":"Unsaved:","保存中…":"Saving…","读取失败":"Failed to load","记录已清除":"Records cleared","清除失败":"Failed to clear","测试失败":"Test failed","重试":"Retry","刷新":"Refresh","清除记录":"Clear records","清除中…":"Clearing…","最近错误：":"Recent errors:","自动压缩":"Automatic","模型":"Model","机械":"Mechanical","状态":"Status","压缩引擎":"Compaction engine","算出的触发点":"Calculated trigger point","计算中…":"Calculating…","尚未运行":"Not run yet","最近一次":"Latest run","模型压缩":"Model compaction","压缩次数":"Compaction runs","手动压缩":"Manual compaction","共省":"Total saved","上次用的模型":"Last model used","非模型压缩":"Non-model compaction","手动折页":"Manual folding","接管折页":"Automatic folding takeover","贴图改写":"Image rewrites","上次折页时间":"Last fold time","这个页面渲染时出错了。下面的信息可以直接交给开发者。":"This page failed to render. The details below can be shared with the developer.","再点一次把旧历史换成短卡，不可恢复":"Click again to replace old history with a compact card. This cannot be undone.","机械折页：把旧历史换成短卡，不调模型，不花 token":"Mechanical folding: replace old history with a compact card. No model call or token cost.","（需再点一次确认）":"(Click again to confirm)","这会把旧历史换成短卡，不可恢复。再点一次确认。":"This replaces old history with a compact card and cannot be undone. Click again to confirm.","已排除异常历史用量，当前按消息和工具估算。":"Abnormal historical usage was excluded; estimates are based on messages and tools.","已按新模型的上下文容量重新估算。":"Recalculated using the new model's context capacity.","当前会话的 Compact 后端尚未就绪。":"The Compact backend is not ready for this session.","重试压缩模型":"Retry model compaction","默认推理":"Default reasoning","长度 ":"Length ","启用自动压缩辅助":"Enable automatic compaction assistance","压缩方式":"Compaction strategy","官方优先，失败后救援":"Official first, fallback on failure","直接使用备用模型":"Use fallback model directly","救援前官方失败次数":"Official failures before fallback","次":"attempts","备用模型 1":"Fallback model 1","压缩模型":"Compaction model","请选择模型":"Select a model","模型默认":"Model default","备用模型 2":"Fallback model 2","备用压缩模型":"Secondary fallback model","不启用备用模型":"No fallback model","连通性测试":"Connectivity test","测试长度":"Test size","极小（≈200 tok）":"Tiny (≈200 tokens)","未配置":"Not configured","入境定形":"Ingress shaping","允许密图":"Allow dense images","入境阈值":"Ingress threshold","超过这个量才摘录或贴图。":"Summarize or render as an image only above this size.","传图像素预算":"Image pixel budget","密图节省":"Dense-image savings threshold","折页二次确认":"Confirm folding twice","读取中…":"Loading…","再点一次清空全部历史记录，不可恢复":"Click again to clear all history records. This cannot be undone.","清空所有累计记录，包括磁盘上的统计文件":"Clear all accumulated records, including statistics files on disk.","再点一次确认清除":"Click again to confirm clearing","接管自动压缩阈值":"Override automatic compaction threshold","窗口 ":"Window "," tok · 输出预留 ":" tokens · Reserved output "," tok · 消息预算 ":" tokens · Message budget ","保留原文 ":"Preserved text ","可压区域 ":"Foldable region ","窗口 × ":"Window × ","← 采用":"Use this value","消息预算 − headroom":"Message budget − headroom","预留空间 ":"Reserved headroom ","输出预留 ":"Reserved output ","按当前模型计价：":"Cost estimate for the current model:"," 分 ":" min "," 秒":" sec","未选择压缩模型，且压缩引擎为「机械」：自动压缩会做本地折页。上面的「手动模型压缩」仍会走官方摘要器。":"No compaction model is selected and the engine is Mechanical: automatic compaction will fold history locally. Manual model compaction above still uses the official summarizer.","未选择压缩模型：「手动模型压缩」会走官方摘要器（用当前对话的模型）。官方失败后没有救援模型可接手，届时会提示你选择压缩模型。":"No compaction model is selected. Manual model compaction uses the official summarizer (the current chat model). If it fails, no fallback model is available; you will be asked to select a compaction model.","压缩引擎选了「机械」：自动压缩由本地折页接管，下面这些模型设置只在手动模型压缩与官方 /compact 时才会用到该模型。":"The Mechanical engine handles automatic compaction through local folding. The model settings below apply only to manual model compaction and the official /compact command.","直接使用备用模型 1，失败后切备用模型 2，官方摘要器不参与。自动压缩和「手动模型压缩」都按这个走。":"Use fallback model 1 directly, then fallback model 2 if it fails. The official summarizer is bypassed. Applies to automatic and manual model compaction.","真正负责压缩的模型。超长历史自动分块，保留近期消息和原始记录。":"The model that performs compaction. Long histories are split into chunks while recent messages and original records are preserved.","备用模型 1 · Reasoning level":"Fallback model 1 · Reasoning level","留空表示不启用：备用模型 1 失败就按失败处理，不会换模型重试。":"Leave empty to disable. If fallback model 1 fails, the request fails without retrying another model.","备用模型 2 · Reasoning level":"Fallback model 2 · Reasoning level","真实压缩请求；大档会花掉可观的 token":"Sends a real compaction request; larger tests may use significant tokens.","测试模型 1":"Test model 1","测试模型 2":"Test model 2","只裁当前回合紧邻上一步、还没发送的大 tool_result；已发送前缀逐字节不动。":"Only trims a large tool_result from the immediately preceding step in the current turn, before it is sent. Already-sent content is left byte-for-byte unchanged.","主模型 inputModalities 含 image，且图比原文更省时，才把头段渲染成点阵 PNG。":"Render the leading content as a raster PNG only if the main model supports images and the image is more token-efficient than the original text.","必须与 llm-deepseek 的 imagePixelBudget 一致（默认 640000）。画大了会被请求管线缩小，细节就没了。":"Must match llm-deepseek's imagePixelBudget (default 640000). Larger images are downscaled by the request pipeline and lose detail.","摘录 + 估图 token ≤ 原文的这个比例，才贴 PNG。":"Attach a PNG only when the estimated tokens for the excerpt plus image are at or below this fraction of the original.","「手动机械压缩」要再点一次；关掉则单击立即折页。":"Manual mechanical folding requires a second click. Turn this off to fold immediately with one click.","点“刷新”读取 Host 端计数：入境整形、两种压缩策略各自的次数。":"Select Refresh to read Host counters for ingress shaping and both compaction strategies.","命令：/compact-manager ledger|saviour|auto → 立即用该引擎压缩一次；":"Command: /compact-manager ledger|saviour|auto → run one compaction with that engine immediately;","/compact-manager status → 打印当前生效的触发点。":"/compact-manager status → print the currently active trigger point.","（mechanical 可作为 ledger 的别名）":"(mechanical is also accepted as an alias for ledger)","独立模型压缩 + 本地机械折页。入境定形在工具结果进模型前定形，折页把旧历史换成短卡，两者都不改写已发送的前缀。":"Independent model compaction plus local mechanical folding. Ingress shaping acts on tool results before they reach the model; folding replaces old history with a compact card. Neither rewrites an already-sent prefix.","决定自动压缩走哪条路：机械＝本地折页接管，不调模型、不花 token；模型＝由压缩模型参与，具体是「官方优先失败后救援」还是「直接用模型」由下方「压缩方式」决定。手动按钮不受它影响：「手动模型压缩」永远走模型路径（具体按「压缩方式」），「手动机械压缩」永远折页。":"Chooses the automatic compaction path: Mechanical uses local folding without a model call or token cost; Model uses the configured compaction model. The strategy below determines whether the official summarizer runs first or the model is used directly. Manual buttons are unaffected: model compaction follows the selected strategy, while mechanical compaction always folds locally.","引擎决定由谁压缩，下面的数值决定什么时候压缩。改动即时生效并自动保存，下面的结果同步重算。":"The engine determines what performs compaction; the values below determine when it runs. Changes take effect immediately and are saved automatically, with results recalculated below.","开启：用本页的数值判断何时压缩（默认值与官方一致，所以不改也不会变）。关闭：完全沿用 compaction-basic 自带配置。":"On: use the values on this page to determine when to compact (defaults match the official settings). Off: use the built-in compaction-basic configuration.","触发线比例":"Trigger threshold ratio","上下文用到窗口的这个比例就触发压缩。但 headroom 是绝对值，窗口较小时它会更早生效，实际触发点总以右侧算出的为准。":"Compaction starts when context usage reaches this fraction of the window. Headroom is an absolute value and may trigger earlier for smaller windows; the calculated trigger point on the right is authoritative.","预留空间 headroom":"Reserved headroom","必须空着不用的 token 数，留给系统提示词变动和下一轮增长。固定 65536 在 1M 窗口只占 6.5%，在 131K 窗口会占掉一半——小窗口提前压缩就是它造成的。":"The number of tokens that must remain unused for system-prompt changes and the next turn. A fixed 65,536 tokens is only 6.5% of a 1M window but half of a 131K window, causing earlier compaction on smaller windows.","保留原文 retain":"Preserve original text (retain)","压缩后最近的这部分原文逐字保留，只压更早的。按消息预算（窗口 − 输出预留）算，不是按窗口。必须明显小于触发线，否则保留段会吞掉整个可压区域。":"Keep this much of the most recent conversation verbatim and compact only older content. It is measured against the message budget (window minus reserved output), not the full window. Keep it well below the trigger threshold or it may consume the entire foldable region.","接管开关已关闭，以下按本页数值试算；实际生效的是官方配置（默认 80% / 65536 / 16%）。":"The override is off. The values below are a preview; the active official settings are 80% / 65536 / 16%.","headroom 是绝对值，在这个窗口里它比触发线更紧，所以实际触发点被它压低到 ":"Headroom is an absolute value. Here it is more restrictive than the ratio, lowering the actual trigger point to ","窗口足够大，headroom 让位于触发线比例，实际触发点就是 ":"The window is large enough for the ratio to take precedence over headroom. The actual trigger point is ","保留比例 ":"Retain ratio ","% 会让保留段达到或超过触发点，":"% would make the preserved section reach or exceed the trigger point, ","每次压缩都会找不到可安全压缩的区域。已自动下调为 ":"leaving no safely foldable region. Automatically reduced to ","当前会话还没有路由过的模型，无法得到上下文窗口。先发一条消息，或先在别处选好模型。":"No model has been routed in this session, so its context window is unknown. Send a message or select a model elsewhere first."," 已吃满消息预算 ":" has consumed the entire message budget "," tok，永远不会压缩。请调小 headroom。":" tokens; compaction will never run. Reduce headroom."," 已超过窗口 ":" exceeds the context window ","正在读取…":"Loading…"},"ru":{"合并摘要":"Объединение сводки","折页":"Сворачивание истории","正在提交":"Применение изменений","等待当前步骤结束":"Ожидание завершения текущего шага","正在折页":"Сворачивание истории","正在合并摘要":"Объединение сводки","正在压缩":"Сжатие","手动模型压缩":"Сжать моделью","再点一次确认折页":"Нажмите ещё раз для подтверждения","手动机械压缩":"Механически свернуть историю","压缩管理":"Управление сжатием","正在读取设置…":"Загрузка настроек…","测试中…":"Выполняется тест…","通过":"Успешно","失败":"Ошибка","未知错误":"Неизвестная ошибка","取消":"Отмена","已自动保存":"Сохранено автоматически","未保存：":"Не сохранено:","保存中…":"Сохранение…","读取失败":"Ошибка чтения","记录已清除":"Записи очищены","清除失败":"Не удалось очистить","测试失败":"Ошибка теста","重试":"Повторить","刷新":"Обновить","清除记录":"Очистить записи","清除中…":"Очистка…","最近错误：":"Последние ошибки:","自动压缩":"Автоматическое","模型":"Модель","机械":"Механический","状态":"Состояние","压缩引擎":"Движок сжатия","算出的触发点":"Рассчитанный порог","计算中…":"Расчёт…","尚未运行":"Ещё не запускалось","最近一次":"Последний запуск","模型压缩":"Сжатие моделью","压缩次数":"Количество сжатий","手动压缩":"Ручное сжатие","共省":"Всего сэкономлено","上次用的模型":"Последняя использованная модель","非模型压缩":"Сжатие без модели","手动折页":"Ручное сворачивание","接管折页":"Перехват сворачивания","贴图改写":"Преобразование в изображения","上次折页时间":"Время последнего сворачивания","这个页面渲染时出错了。下面的信息可以直接交给开发者。":"Не удалось отобразить эту страницу. Эти сведения можно отправить разработчику.","再点一次把旧历史换成短卡，不可恢复":"Нажмите ещё раз, чтобы заменить старую историю краткой карточкой. Отменить это нельзя.","机械折页：把旧历史换成短卡，不调模型，不花 token":"Механическое сворачивание: заменить старую историю краткой карточкой. Без вызова модели и расхода токенов.","（需再点一次确认）":"(Нужно повторное нажатие для подтверждения)","这会把旧历史换成短卡，不可恢复。再点一次确认。":"Старая история будет заменена краткой карточкой. Это необратимо. Нажмите ещё раз для подтверждения.","已排除异常历史用量，当前按消息和工具估算。":"Аномальные исторические расходы исключены; оценка основана на сообщениях и инструментах.","已按新模型的上下文容量重新估算。":"Пересчитано с учётом размера контекста новой модели.","当前会话的 Compact 后端尚未就绪。":"Бэкенд Compact для этой сессии ещё не готов.","重试压缩模型":"Повторить сжатие моделью","默认推理":"По умолчанию модели","长度 ":"Длина ","启用自动压缩辅助":"Включить помощь автоматическому сжатию","压缩方式":"Способ сжатия","官方优先，失败后救援":"Сначала штатный, затем резервный","直接使用备用模型":"Сразу использовать резервную модель","救援前官方失败次数":"Число ошибок штатного сжатия до переключения","次":"попыток","备用模型 1":"Резервная модель 1","压缩模型":"Модель сжатия","请选择模型":"Выберите модель","模型默认":"По умолчанию модели","备用模型 2":"Резервная модель 2","备用压缩模型":"Вторая резервная модель","不启用备用模型":"Не использовать резервную модель","连通性测试":"Проверка соединения","测试长度":"Размер теста","极小（≈200 tok）":"Минимальный (≈200 токенов)","未配置":"Не настроено","入境定形":"Обработка входящих данных","允许密图":"Разрешить плотные изображения","入境阈值":"Порог входящих данных","超过这个量才摘录或贴图。":"Сокращать текст или создавать изображение только при превышении этого объёма.","传图像素预算":"Бюджет пикселей изображения","密图节省":"Порог экономии для плотного изображения","折页二次确认":"Повторное подтверждение сворачивания","读取中…":"Чтение…","再点一次清空全部历史记录，不可恢复":"Нажмите ещё раз, чтобы очистить всю историю. Это необратимо.","清空所有累计记录，包括磁盘上的统计文件":"Очистить все накопленные записи, включая файлы статистики на диске.","再点一次确认清除":"Нажмите ещё раз для подтверждения очистки","接管自动压缩阈值":"Переопределить порог автоматического сжатия","窗口 ":"Окно контекста "," tok · 输出预留 ":" токенов · Резерв вывода "," tok · 消息预算 ":" токенов · Бюджет сообщений ","保留原文 ":"Сохраняемый текст ","可压区域 ":"Область сжатия ","窗口 × ":"Окно × ","← 采用":"Применить это значение","消息预算 − headroom":"Бюджет сообщений − headroom","预留空间 ":"Резерв свободного места ","输出预留 ":"Резерв вывода ","按当前模型计价：":"Расчёт стоимости для текущей модели:"," 分 ":" мин "," 秒":" сек","未选择压缩模型，且压缩引擎为「机械」：自动压缩会做本地折页。上面的「手动模型压缩」仍会走官方摘要器。":"Модель сжатия не выбрана, а движок установлен в режим «Механический»: автоматическое сжатие будет сворачивать историю локально. Ручное сжатие моделью по-прежнему использует штатный суммаризатор.","未选择压缩模型：「手动模型压缩」会走官方摘要器（用当前对话的模型）。官方失败后没有救援模型可接手，届时会提示你选择压缩模型。":"Модель сжатия не выбрана. Ручное сжатие моделью использует штатный суммаризатор (модель текущего диалога). Если он завершится ошибкой, резервной модели нет — система предложит её выбрать.","压缩引擎选了「机械」：自动压缩由本地折页接管，下面这些模型设置只在手动模型压缩与官方 /compact 时才会用到该模型。":"机械引擎会通过本地折叠接管自动压缩。以下模型设置仅用于手动模型压缩和官方 /compact 命令。","直接使用备用模型 1，失败后切备用模型 2，官方摘要器不参与。自动压缩和「手动模型压缩」都按这个走。":"直接使用备用模型 1，失败后切换到备用模型 2，不调用官方摘要器。自动压缩和手动模型压缩均采用此策略。","真正负责压缩的模型。超长历史自动分块，保留近期消息和原始记录。":"实际执行压缩的模型。超长历史会自动分块，同时保留近期消息和原始记录。","备用模型 1 · Reasoning level":"备用模型 1 · 推理级别","留空表示不启用：备用模型 1 失败就按失败处理，不会换模型重试。":"留空表示禁用：备用模型 1 失败后直接判定失败，不会切换其他模型重试。","备用模型 2 · Reasoning level":"备用模型 2 · 推理级别","真实压缩请求；大档会花掉可观的 token":"会发送真实的压缩请求；较大的测试可能消耗大量 token。","测试模型 1":"测试模型 1","测试模型 2":"测试模型 2","只裁当前回合紧邻上一步、还没发送的大 tool_result；已发送前缀逐字节不动。":"只裁剪当前轮次紧邻上一步、尚未发送的大型 tool_result；已经发送的前缀逐字节保持不变。","主模型 inputModalities 含 image，且图比原文更省时，才把头段渲染成点阵 PNG。":"仅当主模型的 inputModalities 包含 image，且图像比原文更节省 token 时，才将前段内容渲染为点阵 PNG。","必须与 llm-deepseek 的 imagePixelBudget 一致（默认 640000）。画大了会被请求管线缩小，细节就没了。":"必须与 llm-deepseek 的 imagePixelBudget 一致（默认 640000）。尺寸过大的图像会被请求管线缩小，导致细节丢失。","摘录 + 估图 token ≤ 原文的这个比例，才贴 PNG。":"只有当摘录与图像的预估 token 总量不超过原文的这一比例时，才附加 PNG。","「手动机械压缩」要再点一次；关掉则单击立即折页。":"手动机械压缩需要再次点击确认；关闭后，单击即可立即折叠历史。","点“刷新”读取 Host 端计数：入境整形、两种压缩策略各自的次数。":"点击“刷新”读取 Host 端计数：入站整形以及两种压缩策略各自的执行次数。","命令：/compact-manager ledger|saviour|auto → 立即用该引擎压缩一次；":"命令：/compact-manager ledger|saviour|auto → 立即使用指定引擎执行一次压缩；","/compact-manager status → 打印当前生效的触发点。":"/compact-manager status → 输出当前生效的触发阈值。","（mechanical 可作为 ledger 的别名）":"（mechanical 也可作为 ledger 的别名）","独立模型压缩 + 本地机械折页。入境定形在工具结果进模型前定形，折页把旧历史换成短卡，两者都不改写已发送的前缀。":"独立的模型压缩与本地机械折叠。入站整形会在工具结果进入模型前处理内容；折叠会将旧历史替换为简短卡片。两者都不会改写已发送的前缀。","决定自动压缩走哪条路：机械＝本地折页接管，不调模型、不花 token；模型＝由压缩模型参与，具体是「官方优先失败后救援」还是「直接用模型」由下方「压缩方式」决定。手动按钮不受它影响：「手动模型压缩」永远走模型路径（具体按「压缩方式」），「手动机械压缩」永远折页。":"决定自动压缩采用哪种方式：机械模式由本地折叠接管，不调用模型、不消耗 token；模型模式使用压缩模型。具体采用“官方优先、失败后备用”还是“直接使用模型”，由下方的“压缩方式”决定。手动按钮不受此设置影响：“手动模型压缩”始终走模型路径，“手动机械压缩”始终执行折叠。","引擎决定由谁压缩，下面的数值决定什么时候压缩。改动即时生效并自动保存，下面的结果同步重算。":"引擎决定由谁执行压缩，下面的数值决定何时触发。修改会立即生效并自动保存，下方结果也会同步重新计算。","开启：用本页的数值判断何时压缩（默认值与官方一致，所以不改也不会变）。关闭：完全沿用 compaction-basic 自带配置。":"开启：使用本页数值判断压缩时机（默认值与官方设置一致，不修改也不会改变行为）。关闭：完全沿用 compaction-basic 的内置配置。","触发线比例":"触发阈值比例","上下文用到窗口的这个比例就触发压缩。但 headroom 是绝对值，窗口较小时它会更早生效，实际触发点总以右侧算出的为准。":"当上下文使用量达到窗口的这一比例时触发压缩。但 headroom 是绝对值，在较小窗口中可能更早生效；实际触发点以右侧计算结果为准。","预留空间 headroom":"预留空间 headroom","必须空着不用的 token 数，留给系统提示词变动和下一轮增长。固定 65536 在 1M 窗口只占 6.5%，在 131K 窗口会占掉一半——小窗口提前压缩就是它造成的。":"必须保留不用的 token 数量，用于系统提示词变化和下一轮增长。固定的 65536 token 在 1M 窗口中仅占 6.5%，在 131K 窗口中却占一半，因此小窗口会更早触发压缩。","保留原文 retain":"保留原文 retain","压缩后最近的这部分原文逐字保留，只压更早的。按消息预算（窗口 − 输出预留）算，不是按窗口。必须明显小于触发线，否则保留段会吞掉整个可压区域。":"压缩后，最近的这部分内容将逐字保留，只压缩更早的历史。按消息预算（窗口减去输出预留）计算，而不是按整个窗口计算。该值必须明显低于触发阈值，否则保留区会占满整个可压缩区域。","接管开关已关闭，以下按本页数值试算；实际生效的是官方配置（默认 80% / 65536 / 16%）。":"接管开关已关闭。以下仅按本页数值进行试算；实际生效的是官方配置（默认 80% / 65536 / 16%）。","headroom 是绝对值，在这个窗口里它比触发线更紧，所以实际触发点被它压低到 ":"headroom 是绝对值。在此窗口中它比比例阈值更严格，因此实际触发点被降低至 ","窗口足够大，headroom 让位于触发线比例，实际触发点就是 ":"窗口足够大，headroom 不再优先，实际触发点由比例阈值决定，为 ","保留比例 ":"保留比例 ","% 会让保留段达到或超过触发点，":"% 会使保留区达到或超过触发点，","每次压缩都会找不到可安全压缩的区域。已自动下调为 ":"这样每次压缩都会找不到安全的可压缩区域。已自动下调为 ","当前会话还没有路由过的模型，无法得到上下文窗口。先发一条消息，或先在别处选好模型。":"当前会话尚未路由过模型，因此无法确定上下文窗口。请先发送一条消息，或在其他位置选择模型。"," 已吃满消息预算 ":" 已占满消息预算 "," tok，永远不会压缩。请调小 headroom。":" token，压缩将永远不会触发。请调小 headroom。"," 已超过窗口 ":" 已超出上下文窗口 ","正在读取…":"正在读取…"}};
function tr(source) { return UI_TRANSLATIONS[activeLocale]?.[source] || UI_TRANSLATIONS.en[source] || source; }

function SettingsPanel() {
  const [locale, changeLocale] = useLocale();
  const chooseLocale = (event) => changeLocale(event.target.value);
  // The trigger tab opens first: it is where the engine choice now lives, and that
  // choice decides which of the other tabs' settings can have any effect.
  const [tab, setTab] = React.useState("trigger");
  const [state, setState] = React.useState(undefined);
  const [models, setModels] = React.useState([]);
  const [efforts, setEfforts] = React.useState([]);
  const [fallbackEfforts, setFallbackEfforts] = React.useState([]);
  // Live-probe state. `probing` holds the model number currently running so the two
  // buttons can disable each other: two simultaneous probes on the same provider
  // would fight over the same rate limit and make both timings meaningless.
  const [probeSize, setProbeSize] = React.useState("tiny");
  const [sizes, setSizes] = React.useState([]);
  const [probing, setProbing] = React.useState("");
  const [probeResults, setProbeResults] = React.useState({});
  const [message, setMessage] = React.useState("");
  // Whether the status line reports a rejected write rather than an acknowledgement.
  const [messageFailed, setMessageFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [health, setHealth] = React.useState(undefined);
  const [healthBusy, setHealthBusy] = React.useState(false);
  const [healthError, setHealthError] = React.useState("");
  // Clearing is irreversible and destroys history that took days to accumulate, so
  // it takes two clicks. The arming decays on its own for the same reason the fold
  // confirmation does: a primed button left alone must not fire on a later click.
  const [resetArmed, setResetArmed] = React.useState(false);
  const [resetBusy, setResetBusy] = React.useState(false);
  const resetTimer = React.useRef(undefined);
  React.useEffect(() => {
    if (!resetArmed) return;
    resetTimer.current = setTimeout(() => setResetArmed(false), ARM_MS);
    return () => clearTimeout(resetTimer.current);
  }, [resetArmed]);
  // Leaving the tab disarms: the confirmation belongs to the screen it was given on.
  React.useEffect(() => { setResetArmed(false); }, [tab]);
  const [preview, setPreview] = React.useState(undefined);
  const [previewBusy, setPreviewBusy] = React.useState(false);

  React.useEffect(() => {
    const abort = new AbortController();
    Promise.all([
      api("", undefined, abort.signal),
      api("?models=1", undefined, abort.signal)
    ]).then(([value, modelList]) => {
      if (abort.signal.aborted) return;
      setState(value);
      setModels(modelList.models ?? []);
      // The Host owns the length options; the page only renders them.
      setSizes(modelList.sizes ?? []);
    }).catch((error) => {
      if (!abort.signal.aborted) setMessage(error.message);
    });
    return () => abort.abort();
  }, []);

  const config = state?.config;

  React.useEffect(() => {
    const abort = new AbortController();
    setEfforts([]);
    if (config?.provider && config.model) {
      api(`?provider=${encodeURIComponent(config.provider)}&model=${encodeURIComponent(config.model)}`, undefined, abort.signal)
        .then((value) => { if (!abort.signal.aborted) setEfforts(value.efforts ?? []); })
        .catch((error) => { if (!abort.signal.aborted) setMessage(error.message); });
    }
    return () => abort.abort();
  }, [config?.provider, config?.model]);

  // Reasoning levels come per model. The fallback model can support a different set
  // than model 1, so its options are fetched separately rather than reused.
  React.useEffect(() => {
    const abort = new AbortController();
    setFallbackEfforts([]);
    if (config?.fallbackProvider && config?.fallbackModel) {
      api(`?provider=${encodeURIComponent(config.fallbackProvider)}&model=${encodeURIComponent(config.fallbackModel)}`, undefined, abort.signal)
        .then((value) => { if (!abort.signal.aborted) setFallbackEfforts(value.efforts ?? []); })
        .catch(() => { if (!abort.signal.aborted) setFallbackEfforts([]); });
    }
    return () => abort.abort();
  }, [config?.fallbackProvider, config?.fallbackModel]);

  // Every mutation goes through `patch`, which both updates the on-screen value and
  // queues the write. Keeping the two together is what makes autosave complete: a
  // control that forgot to call `queueSave` would look saved and silently not be.
  //
  // `patch` must be called with a *complete* value for whatever it changes. The Host
  // rejects half-configured model pairs, and with no Save button there is no moment
  // where "provider chosen, model not yet" could be a legitimate intermediate state —
  // so the pickers hand over provider + model + reasoning level in one call.
  //
  // `enabled` is pinned on here. The page no longer exposes it, so a config stored
  // while the old switch was off would otherwise keep the plugin out of the
  // automatic path forever — the engine choice would look applied but stay unread.
  const patch = (next) => {
    setState((value) => ({ ...value, config: { ...value.config, enabled: true, ...next } }));
    queueSave();
  };

  // --- autosave --------------------------------------------------------------
  // There is no Save button: every edit persists on its own. Four things make that
  // safe rather than sloppy:
  //
  // 1. The write is debounced. Dragging a number field or flipping three switches
  //    would otherwise fire one request per keystroke, and the Host's settings
  //    service would race its own writes. 250ms coalesces a burst and still feels
  //    immediate.
  // 2. The config is read from a ref at send time, not captured in the closure. A
  //    debounced callback closing over an old `config` would write a stale copy and
  //    silently revert whatever changed during the wait.
  // 3. Writes are serialized. The Host resolves model metadata on every save, so two
  //    overlapping requests can finish out of order and leave the older config stored.
  // 4. An edit that lands *during* a round trip must not be overwritten by that
  //    trip's response. `editSeq` is bumped by every patch; a response is only
  //    adopted when the sequence still matches the one it was sent for.
  const latest = React.useRef(undefined);
  latest.current = state?.config;
  const saveTimer = React.useRef(undefined);
  const inFlight = React.useRef(undefined);
  const editSeq = React.useRef(0);
  const noticeTimer = React.useRef(undefined);

  /** Replace the status line, and clear a success notice on its own after a moment. */
  const notice = (text, options = {}) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = undefined;
    setMessage(text);
    setMessageFailed(false);
    if (options.fade) {
      noticeTimer.current = setTimeout(() => {
        noticeTimer.current = undefined;
        setMessage("");
      }, 2000);
    }
  };

  /**
   * Report a rejected write.
   *
   * This is the one state autosave can get wrong in a way a Save button could not:
   * the controls already show the new value, so without an error the user would
   * believe a rejected edit was stored. It stays on screen until the next edit
   * replaces it — no fade, because it is not an acknowledgement.
   */
  const warn = (text) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = undefined;
    setMessage(text);
    setMessageFailed(true);
  };

  const persist = async () => {
    if (inFlight.current) await inFlight.current.catch(() => {});
    const config = latest.current;
    if (!config) return;
    const sentSeq = editSeq.current;
    setSaving(true);
    const run = (async () => {
      try {
        const value = await api("", { action: "settings", config });
        // Only adopt the Host's echo when nothing changed while it was in flight.
        // Adopting it unconditionally would revert a field the user edited during
        // the round trip — the exact race a Save button never had to face.
        if (editSeq.current === sentSeq) {
          setState((previous) => ({ ...previous, config: value.config }));
          notice(tr("已自动保存"), { fade: true });
        }
      } catch (error) {
        // A rejected value must stay visible: the Host refuses half-configured model
        // pairs, and silently keeping the old value would look like the edit worked.
        warn(tr("未保存：") + (error instanceof Error ? error.message : String(error)));
      } finally {
        setSaving(false);
      }
    })();
    inFlight.current = run;
    try {
      await run;
    } finally {
      if (inFlight.current === run) inFlight.current = undefined;
    }
  };

  React.useEffect(() => () => {
    // An edit must not be dropped because the panel closed before the debounce fired.
    // This sends the request directly: the component is unmounting, so updating its
    // state would be pointless work.
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    saveTimer.current = undefined;
    noticeTimer.current = undefined;
    const config = latest.current;
    if (config !== undefined) {
      void api("", { action: "settings", config }).catch(() => {});
    }
  }, []);

  /** Queue a write after the edits stop. */
  const queueSave = () => {
    editSeq.current += 1;
    if (noticeTimer.current !== undefined) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    setMessage(tr("保存中…"));
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      void persist();
    }, 250);
  };

  const loadHealth = () => {
    setHealthBusy(true);
    return api("?health=1").then((value) => {
      setHealth(value);
      setHealthError("");
      setHealthBusy(false);
    }, (error) => {
      setHealth(undefined);
      setHealthError(error?.message || tr("读取失败"));
      setHealthBusy(false);
    });
  };

  /**
   * Clear every stored counter, on disk and in memory.
   *
   * The Host answers with a fresh health payload, so the pane repaints from the
   * cleared state rather than from a local guess at what zero looks like. A
   * separate reload would be a second round trip that could disagree with the
   * first if a compaction happened in between.
   */
  const resetStats = () => {
    if (resetBusy) return;
    if (!resetArmed) {
      setResetArmed(true);
      return;
    }
    setResetArmed(false);
    setResetBusy(true);
    api("", { action: "stats/reset" }).then((value) => {
      setHealth(value);
      setHealthError("");
      setResetBusy(false);
      notice(tr("记录已清除"), { fade: true });
    }, (error) => {
      setResetBusy(false);
      setHealthError(error?.message || tr("清除失败"));
    });
  };

  /**
   * Load the counters when the diagnostics tab opens.
   *
   * The pane used to require a click, which meant the numbers a user looked at
   * were whatever the previous visit had left behind — and after a restart that
   * was nothing at all. Loading on entry makes the reading always match the Host.
   *
   * Keyed on `tab` so it fires once per visit, not on every re-render: `health`
   * changes on each load and would otherwise loop. The busy flag guards the
   * switch-out-and-back case, where a request is still in flight.
   */
  React.useEffect(() => {
    if (tab !== "diag" || healthBusy) return;
    void loadHealth();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadHealth is recreated per render; `tab` is the trigger
  }, [tab]);

  /**
   * Send one real request through the selected model and record what happened.
   *
   * Results are keyed by model number so both stay on screen: comparing model 1
   * against model 2 is the reason to run them in the first place, and a single
   * shared result box would erase the first as soon as the second finished.
   *
   * The elapsed time is measured by the Host, not here, so it excludes this page's
   * own round trip and can be compared across browsers and refresh rates.
   */
  const runProbe = (which) => {
    if (probing) return;
    setProbing(which);
    setProbeResults((previous) => ({ ...previous, [which]: undefined }));
    const query = new URLSearchParams({ probe: "1", model: which, size: probeSize });
    return api("?" + query.toString()).then((value) => {
      setProbeResults((previous) => ({ ...previous, [which]: value }));
      setProbing("");
    }, (error) => {
      setProbeResults((previous) => ({
        ...previous,
        [which]: { ok: false, error: error?.message || tr("测试失败"), ms: 0 }
      }));
      setProbing("");
    });
  };

  /**
   * Render the trigger the Host would actually enforce, from the Host's own
   * resolver.
   *
   * The page must not recompute the formula locally: `threshold = min(window ×
   * ratio, message budget − headroom)` looks trivial, but the inputs (which model
   * is routed, what it reserves for output) live on the Host. A local copy would
   * agree until the day either side changed, and then disagree silently — the
   * page would promise a trigger the engine never uses.
   */
  const loadPreview = () => {
    if (!config) return Promise.resolve();
    setPreviewBusy(true);
    const query = new URLSearchParams({
      threshold: "1",
      ratio: String(config.thresholdRatio ?? ""),
      headroom: String(config.headroomTokens ?? ""),
      retain: String(config.retainRatio ?? "")
    });
    return api("?" + query.toString()).then((value) => {
      setPreview(value);
      setPreviewBusy(false);
    }, (error) => {
      setPreview({ error: error?.message || tr("读取失败") });
      setPreviewBusy(false);
    });
  };

  // Refresh the preview whenever a trigger input changes, so the resolved number
  // tracks the form without a "compute" button the user could forget to press.
  React.useEffect(() => {
    if (!config) return;
    const abort = new AbortController();
    const timer = setTimeout(() => { if (!abort.signal.aborted) void loadPreview(); }, 250);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [config?.thresholdRatio, config?.headroomTokens, config?.retainRatio, config?.thresholdOverride]);

  // Every hook above has run, so an early return is safe from here on. Before the
  // first fetch resolves there is no config, and rendering the form against
  // `undefined` throws on the first field read — which React answers by
  // unmounting the section, so the settings entry disappears with no message.
  if (!config) {
    return h("div", { className: "dsh-ledger-root" },
      h("div", { className: "dsh-ledger-title" },
        h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
        h("h2", null, tr("压缩管理"))),
      h("p", { className: "dsh-ledger-muted" }, message || tr("正在读取设置…"))
    );
  }

  const selected = config?.model ? JSON.stringify([config.provider, config.model]) : "";
  const fallbackSelected = config?.fallbackModel
    ? JSON.stringify([config.fallbackProvider, config.fallbackModel])
    : "";

  const row = (icon, label, hint, control) => h("div", { className: "dsh-ledger-row" },
    h("div", { className: "dsh-ledger-row-head" },
      h("span", { className: "dsh-ledger-row-icon", "aria-hidden": "true" }, h(SettingIcon, { name: icon })),
      h("label", { className: "dsh-ledger-row-label" }, label),
      control
    ),
    hint ? h("p", { className: "dsh-ledger-hint" }, hint) : null
  );

  const toggle = (icon, label, hint, key) => row(icon, label, hint,
    h("input", {
      type: "checkbox",
      className: "dsh-ledger-check",
      checked: config[key] === true,
      onChange: (event) => patch({ [key]: event.target.checked })
    }));

  // `scale` is a unit, not a formatting hint: the config stores a ratio (0.8 for
  // 80%) while the field takes a percentage, so the write path divides and the
  // read path must multiply back. Showing the raw ratio is how 60 became 0.6.
  // `fallback` is already in display units, so it needs no conversion.
  const number = (icon, label, hint, key, options) => {
    const raw = Number(config?.[key]);
    const hasStored = config?.[key] !== null && config?.[key] !== undefined && Number.isFinite(raw);
    return h(NumberField, {
      icon, label, hint, options,
      value: hasStored ? (options.scale ? raw * options.scale : raw) : options.fallback,
      onCommit: (value) => patch({ [key]: options.scale ? value / options.scale : Math.round(value) })
    });
  };

  // Probe controls. Both are closures so they can read the live probe state; the
  // result renderer is shared so model 1 and model 2 always present identically.
  const probeButton = (which, label, subtitle) => h("button", {
    type: "button",
    className: "dsh-cs-button dsh-ledger-probe-btn",
    "data-running": probing === which ? "1" : undefined,
    disabled: probing !== "",
    title: subtitle,
    onClick: () => void runProbe(which)
  },
    probing === which
      ? h("span", null, tr("测试中…"))
      : h("span", null, label, h("em", { className: "dsh-ledger-probe-sub" }, subtitle))
  );

  const probeResult = (which) => {
    const result = probeResults[which];
    if (!result) return null;
    const elapsed = formatMs(result.ms);
    return h("div", {
      className: "dsh-ledger-probe-result",
      "data-ok": result.ok ? "1" : "0"
    },
      h("div", { className: "dsh-ledger-probe-line" },
        h("span", { className: "dsh-ledger-probe-verdict" }, result.ok ? tr("通过") : tr("失败")),
        result.ok ? h("span", { className: "dsh-ledger-probe-ms" }, elapsed) : null,
        result.size ? h("span", { className: "dsh-ledger-probe-dim" }, tr("长度 ") + result.size) : null
      ),
      result.ok
        ? h("div", { className: "dsh-ledger-probe-detail" },
            [
              result.inputTokens !== undefined ? `输入 ${result.inputTokens} tok` : null,
              result.outputTokens !== undefined ? `输出 ${result.outputTokens} tok` : null,
              result.chars ? `摘要 ${result.chars} 字符` : null,
              result.reasoningEffort ? `reasoning ${result.reasoningEffort}` : null
            ].filter(Boolean).join(" · ")
          )
        : h("div", { className: "dsh-ledger-probe-detail" },
            (result.phase ? `[${result.phase}] ` : "") + (result.error || tr("未知错误"))
          ),
      result.ok && result.preview
        ? h("div", { className: "dsh-ledger-probe-preview" }, result.preview)
        : null
    );
  };

  const modelPane = h("div", { className: "dsh-ledger-tabpane" },
    // The engine choice moved to the trigger tab, where it decides whether the
    // threshold numbers are consulted at all. The old tr("启用自动压缩辅助") switch is
    // gone: it defaulted to on and only ever removed the "official summarizer alone"
    // state, which nothing else on this page could describe. `enabled` is pinned on
    // by `patch`, so a config stored with it off cannot keep the plugin out of the
    // automatic path.
    //
    // `压缩方式` is the model branch's own choice, so it is not rendered at all while
    // the engine folds. Greying it out still reserved a row for a decision that
    // cannot be made — the row is gone, not merely uneditable.
    engineChoice(config) === "ledger"
      ? h("p", { className: "dsh-ledger-muted" },
          tr("压缩引擎选了「机械」：自动压缩由本地折页接管，下面这些模型设置只在手动模型压缩与官方 /compact 时才会用到该模型。"))
      : row("replace", tr("压缩方式"),
          config?.mode === "direct"
            ? tr("直接使用备用模型 1，失败后切备用模型 2，官方摘要器不参与。自动压缩和「手动模型压缩」都按这个走。")
            : `先由官方摘要器处理，连续失败 ${config?.rescueAfterFailures ?? 2} 次后交给备用模型 1，再失败才切备用模型 2。自动压缩和「手动模型压缩」都按这个走。`,
          h("select", {
            className: "dsh-ledger-select",
            value: config?.mode ?? "rescue",
            onChange: (event) => patch({ mode: event.target.value })
          },
            h("option", { value: "rescue" }, tr("官方优先，失败后救援")),
            h("option", { value: "direct" }, tr("直接使用备用模型"))
          )),
    // The rescue count belongs to `mode: rescue` only, so it sits directly under the
    // select that chooses it, and disappears with the select it depends on.
    engineChoice(config) !== "ledger" && config?.mode !== "direct"
      ? number("gauge", tr("救援前官方失败次数"),
          `官方摘要器连续失败到这一次数，才交给备用模型 1。自动压缩与「手动模型压缩」共用这个计数。每次失败都是一次完整请求，调到 1 可以少花一次。`,
          "rescueAfterFailures", { min: 1, max: 5, step: 1, suffix: tr("次"), fallback: 2 })
      : null,
    row("bolt", tr("备用模型 1"),
      tr("真正负责压缩的模型。超长历史自动分块，保留近期消息和原始记录。"),
      h("select", {
        className: "dsh-ledger-select dsh-ledger-select-wide",
        value: selected,
          "aria-label": tr("压缩模型"),
        onChange: (event) => {
          const [provider, model] = event.target.value ? JSON.parse(event.target.value) : ["", ""];
          patch({ provider, model, reasoningEffort: "" });
        }
      },
        h("option", { value: "" }, tr("请选择模型")),
        models.map((model) => h("option", {
          key: JSON.stringify([model.provider, model.id]),
          value: JSON.stringify([model.provider, model.id])
        }, `${model.name} · ${model.provider}`))
      )),
    row("gauge", tr("备用模型 1 · Reasoning level"), null,
      h("select", {
        className: "dsh-ledger-select",
        value: config?.reasoningEffort ?? "",
          onChange: (event) => patch({ reasoningEffort: event.target.value })
      },
        h("option", { value: "" }, tr("模型默认")),
        efforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name))
      )),

    // --- fallback model ----------------------------------------------------
    // Model 2 exists because a summarizer can fail for reasons the plugin cannot
    // control (rate limit, truncated output, provider outage). Retrying the same
    // model would hit the same wall, so the second attempt needs a different one.
    row("replace", tr("备用模型 2"),
      config?.fallbackModel
        ? `备用模型 1 失败后自动改用 ${config.fallbackProvider}/${config.fallbackModel}。`
        : tr("留空表示不启用：备用模型 1 失败就按失败处理，不会换模型重试。"),
      h("select", {
        className: "dsh-ledger-select dsh-ledger-select-wide",
        value: fallbackSelected,
          "aria-label": tr("备用压缩模型"),
        onChange: (event) => {
          const [provider, model] = event.target.value ? JSON.parse(event.target.value) : ["", ""];
          patch({ fallbackProvider: provider, fallbackModel: model, fallbackReasoningEffort: "" });
        }
      },
        h("option", { value: "" }, tr("不启用备用模型")),
        models.map((model) => h("option", {
          key: JSON.stringify([model.provider, model.id]),
          value: JSON.stringify([model.provider, model.id])
        }, `${model.name} · ${model.provider}`))
      )),
    config?.fallbackModel
      ? row("gauge", tr("备用模型 2 · Reasoning level"), null,
          h("select", {
            className: "dsh-ledger-select",
            value: config?.fallbackReasoningEffort ?? "",
                  onChange: (event) => patch({ fallbackReasoningEffort: event.target.value })
          },
            h("option", { value: "" }, tr("模型默认")),
            fallbackEfforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name))
          ))
      : null,

    // --- live probe --------------------------------------------------------
    // Resolving a model and listing its reasoning levels proves only that the
    // adapter knows about it. Whether it *answers* is a different question: credits,
    // revoked keys, rate limits, a model that rejects its own reasoning parameter,
    // or a summarizer that returns unusable prose all fail at request time. These
    // two buttons spend one real request to find out before a compaction needs it.
    h("div", { className: "dsh-ledger-probe" },
      h("div", { className: "dsh-ledger-probe-head" },
        h(SettingIcon, { name: "pulse", size: 13 }),
        h("span", { className: "dsh-ledger-probe-title" }, tr("连通性测试")),
        h("span", { className: "dsh-ledger-probe-note" }, tr("真实压缩请求；大档会花掉可观的 token"))
      ),
      h("div", { className: "dsh-ledger-probe-controls" },
        h("label", { className: "dsh-ledger-probe-label" }, tr("测试长度")),
        h("select", {
          className: "dsh-ledger-select",
          value: probeSize,
          disabled: probing !== "",
          "aria-label": tr("测试长度"),
          onChange: (event) => setProbeSize(event.target.value)
        },
          (sizes.length ? sizes : [{ id: "tiny", label: tr("极小（≈200 tok）") }]).map((size) =>
            h("option", { key: size.id, value: size.id }, size.label))
        )
      ),
      h("div", { className: "dsh-ledger-probe-buttons" },
        probeButton("1", tr("测试模型 1"), config?.model ? `${config.provider}/${config.model}` : tr("未配置")),
        probeButton("2", tr("测试模型 2"), config?.fallbackModel ? `${config.fallbackProvider}/${config.fallbackModel}` : tr("未配置"))
      ),
      probeResult("1"),
      probeResult("2")
    ),
  );

  const ingressPane = h("div", { className: "dsh-ledger-tabpane" },
    toggle("ingress", tr("入境定形"),
      tr("只裁当前回合紧邻上一步、还没发送的大 tool_result；已发送前缀逐字节不动。"), "ingress"),
    toggle("image", tr("允许密图"),
      tr("主模型 inputModalities 含 image，且图比原文更省时，才把头段渲染成点阵 PNG。"), "snapImages"),
    number("gauge", tr("入境阈值"), tr("超过这个量才摘录或贴图。"), "minSnapTokens", { min: 200, max: 200000, step: 100, suffix: "tok", fallback: 3000 }),
    number("image", tr("传图像素预算"),
      tr("必须与 llm-deepseek 的 imagePixelBudget 一致（默认 640000）。画大了会被请求管线缩小，细节就没了。"),
      "imagePixelBudget", { min: 200000, max: 4000000, step: 10000, suffix: "px", fallback: 640000 }),
    number("percent", tr("密图节省"), tr("摘录 + 估图 token ≤ 原文的这个比例，才贴 PNG。"), "savingsRatio", { min: 5, max: 100, step: 1, suffix: "%", fallback: 85, scale: 100 }),
    // The confirm toggle belongs with the mechanical half: it guards the manual fold
    // button, which is a ledger feature, not a model one. It was on the model tab
    // only because the fold tab used to hold it.
    toggle("shield", tr("折页二次确认"), tr("「手动机械压缩」要再点一次；关掉则单击立即折页。"), "confirmFold"),
  );

  // The fold tab is gone: everything it held described the same two decisions the
  // model tab already makes. The confirm toggle moved next to the engine choice it
  // belongs to, and the command hint moved here.
  const diagPane = h("div", { className: "dsh-ledger-tabpane" },
    h("div", { className: "dsh-ledger-diag-head" },
      h("button", { type: "button", className: "dsh-ledger-btn", disabled: healthBusy, onClick: loadHealth },
        h(SettingIcon, { name: "pulse", size: 13 }), healthBusy ? tr("读取中…") : tr("刷新")),
      h("button", {
        type: "button",
        className: "dsh-ledger-btn",
        // Same second-click guard as the fold button: the totals are gone for good
        // once removed, and there is no undo to fall back on.
        "data-armed": resetArmed ? "1" : undefined,
        disabled: resetBusy,
        title: resetArmed
          ? tr("再点一次清空全部历史记录，不可恢复")
          : tr("清空所有累计记录，包括磁盘上的统计文件"),
        onClick: resetStats
      },
        h(SettingIcon, { name: "trash", size: 13 }),
        resetBusy ? tr("清除中…") : resetArmed ? tr("再点一次确认清除") : tr("清除记录")),
      health ? h("span", { className: "dsh-ledger-ver" }, "v" + health.version) : null
    ),
    healthError ? h("div", { className: "dsh-ledger-note", "data-error": true }, healthError) : null,
    health ? h(DiagGroups, { health }) : h("p", { className: "dsh-ledger-muted" }, tr("点“刷新”读取 Host 端计数：入境整形、两种压缩策略各自的次数。")),
    health && health.ingress.lastError
      ? h("div", { className: "dsh-ledger-note", "data-error": true }, tr("最近错误：") + health.ingress.lastError)
      : null,
    // The fold-card sample used to sit here, left over from the fold tab that was
    // removed. It was reference material rather than a reading, so it went with
    // that tab: what remains on this tab is the live counters and the commands.
    h("p", { className: "dsh-ledger-muted" },
      tr("命令：/compact-manager ledger|saviour|auto → 立即用该引擎压缩一次；")
      + tr("/compact-manager status → 打印当前生效的触发点。")
      + tr("（mechanical 可作为 ledger 的别名）"))
  );


  // ---------------------------------------------------------------------------
  // 自动压缩 tab: which engine runs it, and the numbers that decide when.
  // ---------------------------------------------------------------------------
  const triggerPane = h(TriggerPane, { config, patch, saving, preview, previewBusy, loadPreview, toggle, number, row });

  const panes = { model: modelPane, trigger: triggerPane, ingress: ingressPane, diag: diagPane };

  return h("div", { className: "dsh-ledger-root", lang: locale },
    h("div", { className: "dsh-ledger-title" },
      h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
      h("h2", null, locale === "ru" ? "Управление сжатием" : "Compact Manager"),
      h("select", { className: "dsh-ledger-locale", "aria-label": "Interface language", value: locale, onChange: chooseLocale },
        h("option", { value: "en" }, "English"), h("option", { value: "ru" }, "Русский")),
      health ? h("span", { className: "dsh-ledger-ver" }, "v" + health.version) : null
    ),
    h("p", { className: "dsh-ledger-muted" }, tr("独立模型压缩 + 本地机械折页。入境定形在工具结果进模型前定形，折页把旧历史换成短卡，两者都不改写已发送的前缀。")),
    h(TabBar, { tabs: [
      { id: "trigger", label: tr("自动压缩"), icon: "gauge" },
      { id: "model", label: tr("模型"), icon: "model" },
      { id: "ingress", label: tr("机械"), icon: "ingress" },
      { id: "diag", label: tr("状态"), icon: "pulse", badge: health && health.ingress.ok === false ? "!" : undefined }
    ], active: tab, onSelect: setTab }),
    panes[tab],
    message
      ? h("div", {
          className: "dsh-ledger-note",
          // A rejected write must not look like the tr("已自动保存") acknowledgement.
          "data-error": messageFailed ? true : undefined,
          role: "status"
        }, message)
      : null
  );
}

function TabBar({ tabs, active, onSelect }) {
  return h("div", { className: "dsh-ledger-tabs", role: "tablist" },
    tabs.map((tab) => h("button", {
      key: tab.id,
      type: "button",
      role: "tab",
      className: "dsh-ledger-tab",
      "data-active": tab.id === active ? "1" : undefined,
      "aria-selected": tab.id === active,
      onClick: () => onSelect(tab.id)
    },
      h(SettingIcon, { name: tab.icon, size: 14 }),
      h("span", null, tab.label),
      tab.badge ? h("span", { className: "dsh-ledger-tab-badge" }, tab.badge) : null
    ))
  );
}

/** Number field that keeps its own text while typing and commits on blur. */
function NumberField({ icon, label, hint, value, disabled, options, onCommit }) {
  const [text, setText] = React.useState(String(value));
  React.useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    onCommit(parsed);
  };
  return h("div", { className: "dsh-ledger-row" },
    h("div", { className: "dsh-ledger-row-head" },
      h("span", { className: "dsh-ledger-row-icon", "aria-hidden": "true" }, h(SettingIcon, { name: icon })),
      h("label", { className: "dsh-ledger-row-label" }, label),
      h("span", { className: "dsh-ledger-num" },
        h("input", {
          type: "number",
          className: "dsh-ledger-input",
          value: text,
          disabled,
          min: options.min,
          max: options.max,
          step: options.step,
          inputMode: "numeric",
          onChange: (event) => setText(event.target.value),
          onBlur: commit,
          onKeyDown: (event) => { if (event.key === "Enter") event.currentTarget.blur(); }
        }),
        options.suffix ? h("span", { className: "dsh-ledger-suffix" }, options.suffix) : null
      )
    ),
    hint ? h("p", { className: "dsh-ledger-hint" }, hint) : null
  );
}

/**
 * The two-strategy choice, as one control.
 *
 * `replaceDefault` and `engine` were separate rows that both answered "fold or
 * model?" — and `chooseFor` reads `replaceDefault` first, so with it on the engine
 * buttons were clickable but unread. One control now writes both fields together,
 * so the stored config cannot say two different things:
 *
 *   机械 → replaceDefault: true   engine: "auto"
 *   模型 → replaceDefault: false  engine: "saviour"
 *
 * `auto` stays reachable through the command line (`/compact-manager auto`) and as
 * the stored default for configs that never touched this row; it is not offered
 * as a button, because "auto" is a rule about the *other* settings, not a third
 * strategy. Neither branch depends on `ENGINES` order.
 */
const ENGINE_CHOICES = [
  ["ledger", tr("机械")],
  ["saviour", tr("模型")]
];

/** Which of the two buttons a config selects. */
function engineChoice(config) {
  return config?.replaceDefault === true || config?.engine === "ledger" ? "ledger" : "saviour";
}

/** The patch for one choice; both fields move together. */
function enginePatch(choice) {
  return choice === "ledger"
    ? { replaceDefault: true, engine: "auto" }
    : { replaceDefault: false, engine: "saviour" };
}

function EngineChoice({ config, onPick }) {
  const active = engineChoice(config);
  return h("span", { className: "dsh-ledger-seg", role: "group", "aria-label": tr("压缩引擎") },
    ENGINE_CHOICES.map(([value, text]) => h("button", {
      key: value,
      type: "button",
      className: "dsh-ledger-seg-btn",
      "data-active": active === value ? "1" : undefined,
      "aria-pressed": active === value,
      disabled: active === value,
      onClick: () => onPick(enginePatch(value))
    }, text))
  );
}

/** The row this control renders. It is the only place that decides who does the
 *  automatic compaction; `压缩方式` below only refines the model branch. */
function engineRow(row, config, patch) {
  return row("replace", tr("压缩引擎"),
    tr("决定自动压缩走哪条路：机械＝本地折页接管，不调模型、不花 token；模型＝由压缩模型参与，具体是「官方优先失败后救援」还是「直接用模型」由下方「压缩方式」决定。手动按钮不受它影响：「手动模型压缩」永远走模型路径（具体按「压缩方式」），「手动机械压缩」永远折页。"),
    h(EngineChoice, { config, onPick: patch }));
}

/**
 * The automatic-compaction trigger, with the resolved number on screen.
 *
 * Three settings decide when a compaction starts, and none of them is meaningful
 * alone — `0.8` means 80% on a million-token window and 25% on a 131K one, because
 * `headroomTokens` is absolute. So this pane does not just collect three numbers:
 * it shows the token count where compaction will actually fire, says which of the
 * two limits decided it, and explains what each field does in that context.
 *
 * The resolved value comes from the Host (`?threshold=1`) rather than from a local
 * copy of the formula, so what the page promises is what the engine enforces.
 */
function TriggerPane({ config, patch, saving, preview, previewBusy, loadPreview, toggle, number, row }) {
  const spec = preview?.spec;
  const known = spec?.known === true;
  const cappedByHeadroom = spec?.cappedBy === "headroom";
  const windowTokens = spec?.contextWindow || 0;
  const percent = known ? spec.thresholdPercent : 0;

  // The bar fills to the trigger, and the retained tail is drawn on top of it: the
  // relationship that matters is retain < threshold, and it is invisible as two
  // separate percentages.
  const retainShare = known && percent > 0 ? Math.min(100, (spec.retainTokens / Math.max(1, spec.thresholdTokens)) * 100) : 0;

  return h("div", { className: "dsh-ledger-tabpane" },
    h("p", { className: "dsh-ledger-muted" },
      tr("引擎决定由谁压缩，下面的数值决定什么时候压缩。改动即时生效并自动保存，下面的结果同步重算。")),

    // The engine choice leads this tab: it decides whether the threshold numbers
    // below are even consulted (the mechanical fold schedules itself), so putting it
    // after them would state the numbers first and their precondition second.
    engineRow(row, config, patch),

    toggle("pulse", tr("接管自动压缩阈值"), 
      tr("开启：用本页的数值判断何时压缩（默认值与官方一致，所以不改也不会变）。关闭：完全沿用 compaction-basic 自带配置。"),
      "thresholdOverride"),

    number("gauge", tr("触发线比例"),
      tr("上下文用到窗口的这个比例就触发压缩。但 headroom 是绝对值，窗口较小时它会更早生效，实际触发点总以右侧算出的为准。"),
      "thresholdRatio", { min: 10, max: 95, step: 1, suffix: "%", fallback: 80, scale: 100 }),

    number("percent", tr("预留空间 headroom"),
      tr("必须空着不用的 token 数，留给系统提示词变动和下一轮增长。固定 65536 在 1M 窗口只占 6.5%，在 131K 窗口会占掉一半——小窗口提前压缩就是它造成的。"),
      "headroomTokens", { min: 0, max: 400000, step: 1024, suffix: "tok", fallback: 65536 }),

    number("list", tr("保留原文 retain"),
      tr("压缩后最近的这部分原文逐字保留，只压更早的。按消息预算（窗口 − 输出预留）算，不是按窗口。必须明显小于触发线，否则保留段会吞掉整个可压区域。"),
      "retainRatio", { min: 2, max: 50, step: 1, suffix: "%", fallback: 16, scale: 100 }),

    h("div", { className: "dsh-ledger-result" },
      h("div", { className: "dsh-ledger-result-head" },
        h("span", { className: "dsh-ledger-result-title" },
          h(SettingIcon, { name: "pulse", size: 13 }), tr("算出的触发点")),
        previewBusy ? h("span", { className: "dsh-ledger-ver" }, tr("计算中…")) : null
      ),

      preview?.error
        ? h("div", { className: "dsh-ledger-note", "data-error": true }, preview.error)
        : null,

      !config?.thresholdOverride && !preview?.error
        ? h("p", { className: "dsh-ledger-muted" },
            tr("接管开关已关闭，以下按本页数值试算；实际生效的是官方配置（默认 80% / 65536 / 16%）。"))
        : null,

      known
        ? h("div", null,
            h("div", { className: "dsh-ledger-big" },
              h("span", { className: "dsh-ledger-big-num" }, formatTokens(spec.thresholdTokens)),
              h("span", { className: "dsh-ledger-big-unit" }, "tok"),
              h("span", { className: "dsh-ledger-big-pct" }, percent.toFixed(1) + "%")
            ),
            h("p", { className: "dsh-ledger-hint" },
              tr("窗口 ") + formatTokens(windowTokens) + tr(" tok · 输出预留 ") + formatTokens(spec.reservedTokens)
              + tr(" tok · 消息预算 ") + formatTokens(spec.messageBudget) + " tok"),

            h("div", { className: "dsh-ledger-bar", title: `触发点 ${spec.thresholdTokens} tok` },
              h("div", { className: "dsh-ledger-bar-fill", style: { width: Math.min(100, percent) + "%" } },
                h("div", { className: "dsh-ledger-bar-retain", style: { width: retainShare + "%" } })
              )
            ),
            h("div", { className: "dsh-ledger-bar-legend" },
              h("span", null, h("i", { className: "dsh-ledger-swatch", "data-kind": "retain" }),
                tr("保留原文 ") + formatTokens(spec.retainTokens) + " tok"),
              h("span", null, h("i", { className: "dsh-ledger-swatch", "data-kind": "foldable" }),
                tr("可压区域 ") + formatTokens(Math.max(0, spec.thresholdTokens - spec.retainTokens)) + " tok")
            ),

            h("div", { className: "dsh-ledger-calc" },
              h("div", { className: "dsh-ledger-calc-row", "data-win": cappedByHeadroom ? undefined : "1" },
                h("code", null, tr("窗口 × ") + (spec.thresholdRatio * 100).toFixed(0) + "%"),
                h("span", null, "= " + formatTokens(spec.byRatio) + " tok"),
                cappedByHeadroom ? null : h("em", null, tr("← 采用"))
              ),
              h("div", { className: "dsh-ledger-calc-row", "data-win": cappedByHeadroom ? "1" : undefined },
                h("code", null, tr("消息预算 − headroom")),
                h("span", null, "= " + formatTokens(spec.byHeadroom) + " tok"),
                cappedByHeadroom ? h("em", null, tr("← 采用")) : null
              ),
              h("div", { className: "dsh-ledger-calc-note" },
                cappedByHeadroom
                  ? tr("headroom 是绝对值，在这个窗口里它比触发线更紧，所以实际触发点被它压低到 ")
                    + percent.toFixed(1) + "%。"
                  : tr("窗口足够大，headroom 让位于触发线比例，实际触发点就是 ")
                    + (spec.thresholdRatio * 100).toFixed(0) + "%。")
            ),

            spec.retainClamped
              ? h("div", { className: "dsh-ledger-note", "data-error": true },
                  tr("保留比例 ") + (spec.retainRatio * 100).toFixed(0) + tr("% 会让保留段达到或超过触发点，")
                  + tr("每次压缩都会找不到可安全压缩的区域。已自动下调为 ") + formatTokens(spec.retainTokens) + " tok。")
              : null
          )
        : h("p", { className: "dsh-ledger-muted", "data-error": preview?.error ? undefined : true },
            preview?.error ? "" : spec?.reason === "no-window"
              ? tr("当前会话还没有路由过的模型，无法得到上下文窗口。先发一条消息，或先在别处选好模型。")
              : spec?.reason === "headroom-over-budget"
                ? tr("预留空间 ") + formatTokens(spec.headroomTokens) + tr(" 已吃满消息预算 ") + formatTokens(spec.messageBudget) + tr(" tok，永远不会压缩。请调小 headroom。")
                : spec?.reason === "reserved-over-window"
                  ? tr("输出预留 ") + formatTokens(spec.reservedTokens) + tr(" 已超过窗口 ") + formatTokens(spec.contextWindow) + " tok。"
                  : tr("正在读取…")),

      preview?.model
        ? h("p", { className: "dsh-ledger-muted" }, tr("按当前模型计价：") + preview.model.provider + "/" + preview.model.model)
        : null
    ),

    h("p", { className: "dsh-ledger-muted" }, "命令：/compact-manager status 会打印当前生效的触发点。"),
  );
}


/**
 * Diagnostics, split the way the plugin actually works: the model path and the
 * non-model path.
 *
 * Every earlier attempt grouped by subsystem (ingress vs compaction) and ended up
 * mixing the two strategies inside one group, which left the pane unable to answer
 * the only question that matters — "did the model ever run, and how much did each
 * strategy save?". The two groups below are disjoint: nothing under 非模型压缩
 * spends tokens, nothing under 模型压缩 avoids spending them.
 *
 * Every cell carries a `title`. These numbers are cumulative and shared by every
 * session in the process, so a bare "0" that is really "no need yet" is
 * indistinguishable from "broken" without a hint.
 */
function DiagGroups({ health }) {
  const shaping = health.shaping ?? health.ingress ?? {};
  const model = health.compaction?.model ?? {};
  const mechanical = health.compaction?.mechanical ?? {};
  const lastRun = model.lastBefore || model.lastAfter
    ? `${formatTokens(model.lastBefore)} → ${formatTokens(model.lastAfter)} tok`
    : tr("尚未运行");

  // The model that answered the most recent run, plus when. Rendered as a full-width
  // row rather than a cell because a provider/model pair plus a timestamp does not fit
  // in a half-width column without truncation — and a truncated model name is exactly
  // the thing this row exists to show.
  const last = model.last ?? {};
  const lastModelLabel = last.provider && last.model
    ? `${last.provider}/${last.model}` + (last.reasoningEffort ? ` · ${last.reasoningEffort}` : "")
    : tr("尚未运行");
  const lastModelNote = last.at
    ? new Date(last.at).toLocaleString()
    : "";

  // The fold has no model to name, so its tr("最近一次") row shows the span and the
  // time. `lastFoldAt` is zero until the first fold of the process, which is a
  // different state from "folded, but the numbers were lost".
  const lastFold = mechanical.lastBefore || mechanical.lastAfter
    ? `${formatTokens(mechanical.lastBefore)} → ${formatTokens(mechanical.lastAfter)} tok`
    : tr("尚未运行");
  const lastFoldNote = mechanical.lastAt ? new Date(mechanical.lastAt).toLocaleString() : "";

  // The group holds two different ways of saving tokens locally — folding old
  // history into a short card, and reshaping oversized tool results — and 共省 is
  // read as the group's total. Summing them here is the honest number: reporting
  // only the shaping half made a fold that saved 67k sit beside "共省 0 tok".
  const mechanicalSaved = (Number(mechanical.savedTokens) || 0) + (Number(shaping.savedTokens) || 0);

  return h("div", { className: "dsh-ledger-diag-groups" },
    h("div", { className: "dsh-ledger-diag-group", "data-kind": "model" },
      h(DiagGroupHead, { title: tr("模型压缩"), note: "调模型生成摘要，会花 token；官方摘要器也算在内" }),
      h("div", { className: "dsh-ledger-grid" },
        // The total (tr("压缩次数")) was removed on request: it was the sum of the two
        // cells below, so it repeated information the split already carried.
        h(DiagCell, {
          label: "接管压缩",
          value: String(model.autoRuns ?? 0),
          title: "自动触发的模型压缩：上下文达到阈值，或官方引擎失败后由本插件接管。你没有点击，是它在自己跑。"
        }),
        h(DiagCell, {
          label: tr("手动压缩"),
          value: String(model.manualRuns ?? 0),
          title: "你主动触发的模型压缩：输入栏「手动模型压缩」按钮，或 /compact-manager 命令。官方摘要器与压缩模型的运行都算在这里。"
        }),
        h(DiagCell, {
          label: tr("失败"),
          value: String(model.failures ?? 0),
          bad: (model.failures ?? 0) > 0,
          title: "模型压缩真正报错的次数：官方摘要器失败与压缩模型失败都计入，因为它们都花掉了一次请求。用户主动取消不计入。"
        }),
        h(DiagCell, {
          label: tr("共省"),
          value: formatTokens(model.savedTokens) + " tok",
          title: "累计省下的 token：每次压缩前后请求估算之差求和。"
        }),
        h(DiagCell, {
          label: tr("最近一次"),
          value: lastRun,
          title: "最近一次成功的模型压缩：压缩前估算 → 压缩后估算。"
        })
      ),
      // Full-width: the model identity is the answer to "which one actually ran",
      // and a fallback needs to name both models, which does not fit half a row.
      h("div", { className: "dsh-ledger-last-model", "data-fellback": last.fellBack ? "1" : undefined },
        h("span", { className: "dsh-ledger-last-model-key" }, tr("上次用的模型")),
        h("span", { className: "dsh-ledger-last-model-val", title: lastModelLabel }, lastModelLabel),
        lastModelNote ? h("span", { className: "dsh-ledger-last-model-at" }, lastModelNote) : null,
        last.fellBack && last.failedModel
          ? h("span", { className: "dsh-ledger-last-model-note" },
              `模型 1（${last.failedProvider}/${last.failedModel}）失败，已用备用模型`)
          : null
      )
    ),
    h("div", { className: "dsh-ledger-diag-group", "data-kind": "mechanical" },
      h(DiagGroupHead, { title: tr("非模型压缩"), note: "本地改写，不调模型、不花 token" }),
      h("div", { className: "dsh-ledger-grid" },
        // Cell order mirrors the model group on purpose: the two trigger counts
        // first, then 失败, then 共省, then 最近一次. Reading the two groups side by
        // side should compare the same positions, not two different layouts.
        h(DiagCell, {
          label: tr("手动折页"),
          value: String(mechanical.manual ?? 0),
          title: "你点「手动机械压缩」的次数，或 /compact-manager ledger。把旧历史换成短卡。"
        }),
        h(DiagCell, {
          label: tr("接管折页"),
          value: String(mechanical.replaced ?? 0),
          title: "「压缩引擎」选「机械」时，本该调模型的自动路径被改成折页的次数。大于 0 说明该设置在起作用。"
        }),
        h(DiagCell, {
          label: tr("失败"),
          value: String(shaping.failures ?? 0),
          bad: (shaping.failures ?? 0) > 0,
          title: "入境改写被会话拒绝的次数（surface op 格式不符、append 失败等）。一次处理遇到第一个错误就停。"
        }),
        h(DiagCell, {
          label: tr("共省"),
          value: formatTokens(mechanicalSaved) + " tok",
          title: "本组累计省下的估算 token：折页省量 + 入境定形省量。两者都是本地改写，不花 token。"
        }),
        h(DiagCell, {
          label: "最近一次折页",
          value: lastFold,
          title: "最近一次成功的机械折页：折页前估算 → 折页后估算。"
        }),
        // 已定形 / 状态 / 会话 API / 钩住引擎 were removed on request: they were
        // implementation health, not a reading of what the plugin saved. 贴图改写
        // stays as the one reshaping detail the saved-token total cannot convey.
        h(DiagCell, {
          label: tr("贴图改写"),
          value: String(shaping.snapped ?? 0),
          title: "有多少个超大的工具结果被改写成了密排 PNG（省得比原文多才贴）。「允许密图」关闭时恒为 0。"
        })
      ),
      // Full-width row, mirroring 上次用的模型 in the model group: the fold has no
      // model to name, so this row carries the timestamp that group shows on the
      // right of its own last-run row.
      h("div", { className: "dsh-ledger-last-model" },
        h("span", { className: "dsh-ledger-last-model-key" }, tr("上次折页时间")),
        h("span", { className: "dsh-ledger-last-model-val", title: lastFoldNote || tr("尚未运行") }, lastFoldNote || tr("尚未运行"))
      )
    )
  );
}


function DiagGroupHead({ title, note }) {
  return h("div", { className: "dsh-ledger-diag-group-head" },
    h("span", { className: "dsh-ledger-diag-group-title" }, title),
    note ? h("span", { className: "dsh-ledger-diag-group-note", title: note }, note) : null
  );
}

function DiagCell({ label, value, bad, title }) {
  return h("div", { className: "dsh-ledger-cell", "data-bad": bad ? "1" : undefined, title: title || undefined },
    h("span", { className: "dsh-ledger-cell-key" }, label),
    h("span", { className: "dsh-ledger-cell-val", title: title || String(value) }, value)
  );
}

function formatTokens(value) {
  const number = Number(value) || 0;
  if (number >= 1000) return (number / 1000).toFixed(number >= 10000 ? 0 : 1) + "k";
  return String(Math.round(number));
}

/**
 * Elapsed time, in the unit that reads best.
 *
 * Sub-second results are the common case for a small probe, and "0.4s" is far more
 * informative there than "400ms" is at ten seconds — so the unit follows the
 * magnitude rather than being fixed.
 */
function formatMs(value) {
  const ms = Math.max(0, Number(value) || 0);
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + " s";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return minutes + tr(" 分 ") + seconds + tr(" 秒");
}


const ICON_PATHS = {
  ingress: ["M12 3v9", "m8 8 4 4 4-4", "M5 16v2a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-2"],
  image: ["M4 5h16v14H4z", "m5 16 4-5 3 4 2-2 4 3"],
  gauge: ["M5 17a8 8 0 1 1 14 0", "m12 17 4-5"],
  percent: ["M7 7h.01M17 17h.01", "M17 7 7 17"],
  replace: ["M4 8h12l-3-3", "M20 16H8l3 3"],
  shield: ["M12 4l7 3v5c0 4-3 6.5-7 8-4-1.5-7-4-7-8V7z", "m9 12 2 2 4-4"],
  pulse: ["M3 12h4l2-5 3 10 2-5h7"],
  trash: ["M5 7h14", "M10 4h4", "M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12", "M10 11v6", "M14 11v6"],
  list: ["M4 7h16M4 12h16M4 17h10"],
  model: ["M12 3l7 4v10l-7 4-7-4V7z", "M12 12l7-4", "M12 12v9", "M12 12 5 8"],
  bolt: ["M13 2 4 14h7l-1 8 10-12h-7l1-8z"]
};

function SettingIcon({ name, size }) {
  const paths = ICON_PATHS[name] ?? ICON_PATHS.pulse;
  return h("svg", {
    viewBox: "0 0 24 24",
    width: size || 15,
    height: size || 15,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true"
  }, paths.map((d, index) => h("path", { key: index, d })));
}

/**
 * Error boundary for the settings page.
 *
 * Without one, a render-time throw unmounts the whole settings dialog — the user
 * sees a blank page and no explanation. Catching it here keeps the rest of the
 * dialog alive and prints the message, which is also the only way to read such a
 * failure back from a shipped desktop build.
 */
class SectionBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error("[dsh-compact-manager] settings page crashed:", error, info);
  }
  render() {
    const error = this.state.error;
    if (error) {
      return h("div", { className: "dsh-ledger-root" },
        h("div", { className: "dsh-ledger-title" },
          h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
          h("h2", null, tr("压缩管理"))),
        h("p", { className: "dsh-ledger-muted" }, tr("这个页面渲染时出错了。下面的信息可以直接交给开发者。")),
        h("div", { className: "dsh-ledger-note", "data-error": true }, String(error?.message ?? error)),
        h("div", { className: "dsh-ledger-note" }, String(error?.stack ?? "")),
        h("button", { type: "button", className: "dsh-ledger-btn", onClick: () => this.setState({ error: null }) }, tr("重试"))
      );
    }
    return this.props.children ?? null;
  }
}

// ---------------------------------------------------------------------------
// Settings nav glyph
// ---------------------------------------------------------------------------

/**
 * Why this exists: the settings nav paints its glyph from a fixed table keyed by
 * section id — `navIcon()` in `@deepseek-ai/dsh-client-ui-settings-general` knows
 * account / models / agent-presets / plugins / archived-sessions, and every other
 * id falls back to the settings gear. A slot registration cannot supply its own:
 * the entry carries an `icon` field, but `navIcon(row.id)` never reads it, so
 * passing one changes nothing.
 *
 * So the row is decorated after the fact, the technique dsh-skills-manager uses
 * for the same problem: match the nav button whose label is ours, mark it, and
 * let one owned stylesheet hide the host `svg` and paint the official compact
 * mark as a masked `::before`. Matching on the label (not on position) means the
 * decoration survives reordering and does not touch the other rows. Every marker
 * and the stylesheet are removed again when this fiber unloads, so disabling the
 * plugin restores the host gear exactly.
 */

/**
 * Whether a plugin-detail slot subject names this plugin.
 *
 * The slot is rendered on all three tiers of the plugin manager, and each hands
 * over a different subject shape:
 *
 * - `{ kind: "bundle", pkg }`  — a package's own page, the tier the desktop app
 *   opens for an installed plugin; identified by `pkg.name`.
 * - `{ kind: "row", pkg, row }` — one component row inside a package page, or a
 *   profile entry; identified by `row.moduleName`.
 * - `{ kind: "item", id }`      — an official plugin's card; identified by `id`.
 *
 * Anything else (an unknown shape, a Host that renames the fields) renders
 * nothing rather than throwing: a throw here unmounts the whole detail page.
 */
function ownsSubject(subject) {
  if (!subject || typeof subject !== "object") return false;
  if (subject.kind === "bundle") return subject.pkg?.name === PACKAGE;
  if (subject.kind === "row") return subject.row?.moduleName === PACKAGE;
  if (subject.kind === "item") return subject.id === PACKAGE;
  return false;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const inject = ["slots"];
const name = PACKAGE + "-client";

function apply(ctx) {
  // One owned <style> element, keyed by plugin so a reload replaces it instead of
  // stacking a second copy, and removed when this fiber unloads.
  ctx.effect(() => {
    const id = PACKAGE + "/style.css";
    let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(id) + "]");
    if (tag === null) {
      tag = document.createElement("style");
      tag.dataset.plugin = PACKAGE;
      tag.dataset.pluginCss = id;
      document.head.appendChild(tag);
    }
    tag.textContent = CSS;
    return () => { tag.remove(); };
  }, PACKAGE + ": css");

  ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
    name: "conversation.input.right",
    id: "compact-manager-popup-anchor",
    order: 100,
    inject: (sessionId) => ({ sessionId })
  }, PopupBridge));

  // The settings pane owns the form. `label` is what the settings nav shows, and
  // `SectionBoundary` keeps a render-time throw from unmounting the whole dialog.
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "compact-manager",
    order: 18,
    label: () => tr("压缩管理")
  }, () => h(SectionBoundary, null, h(SettingsPanel))));

  // The icon beside that nav row. The shell renders
  // `renderSlot("settings.section.icon", { size: 16, active }, { only: row.id,
  // fallback: navIcon(row.id) })`, so an unregistered id falls back to the generic
  // gear. Registering here is what turns that gear into the compaction mark —
  // this used to be done by hiding the fallback with CSS and painting a pseudo
  // element, which left the gear visible because it sits in a wrapper span.
  // `{ only: id }` scopes it: the slot is rendered once per settings row.
  ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
    name: "settings.section.icon",
    id: "compact-manager",
    order: 18
  }, (props) => h(FoldBoltIcon, { size: props?.size ?? 16 })));

  // The plugin detail page alternative, disabled: the same form used to render
  // inside the plugin's own detail page. Kept as a comment rather than deleted so
  // moving it back is one uncomment. `ownsSubject` below is kept for the same
  // reason — it is only needed by this registration.
  //
  // ctx.slots.inject("plugins.detail.section", () => ctx.slots.register({
  //   name: "plugins.detail.section",
  //   id: "compact-manager",
  //   order: 18
  // }, (props) => (ownsSubject(props?.subject) ? h(SectionBoundary, null, h(SettingsPanel)) : null)));
}

exports.PopupBridge = PopupBridge;
exports.CompactFooter = CompactFooter;
exports.SettingsPanel = SettingsPanel;
exports.DiagGroups = DiagGroups;
exports.DiagCell = DiagCell;
exports.TriggerPane = TriggerPane;
exports.FoldBoltIcon = FoldBoltIcon;
exports.apply = apply;
exports.inject = inject;
exports.name = name;
