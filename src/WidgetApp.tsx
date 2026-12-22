import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  onWidgetDraft,
  onWidgetNotice,
  onWidgetReady,
  onWidgetReceipt,
  onWidgetVisibility,
  type WidgetNoticePayload,
  type WidgetReadyPayload,
  type WidgetReceiptPayload,
} from "./lib/events";
import {
  getFragment,
  getFragments,
  isTauri,
  openQuickCapture,
  setWidgetInsightVisible,
  setInsightPinned,
  setWidgetPanelVisible,
  sendWidgetReceipt,
  showWidgetMenu,
  showWidgetNotice,
  widgetReady,
} from "./lib/invoke";
import { Icon } from "./components/ui/icon";
import { AppMark } from "./components/AppMark";
import { initFragments, useFragments } from "./stores/fragments";
import { useSettings } from "./stores/settings";
import { imageSrc, stripImageMarker } from "./lib/media";
import { clipboardDraftIssue } from "./lib/clipboard";
import { CaptureComposer, type CaptureComposerHandle } from "./components/CaptureComposer";
import type { FragmentDetail } from "./types/ipc";

type WidgetKind = "ball" | "panel" | "insight";

// ResizeDirection 在 @tauri-apps/api/window 中未导出，按 startResizeDragging 的实际取值本地声明。
type ResizeDirection =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthEast"
  | "NorthWest"
  | "SouthEast"
  | "SouthWest";

const resizeHandles: ReadonlyArray<{ direction: ResizeDirection; className: string }> = [
  { direction: "North", className: "widget-resize-n" },
  { direction: "South", className: "widget-resize-s" },
  { direction: "East", className: "widget-resize-e" },
  { direction: "West", className: "widget-resize-w" },
  { direction: "NorthEast", className: "widget-resize-ne" },
  { direction: "NorthWest", className: "widget-resize-nw" },
  { direction: "SouthEast", className: "widget-resize-se" },
  { direction: "SouthWest", className: "widget-resize-sw" },
];

const labels: Record<WidgetKind, WidgetReadyPayload["window"]> = {
  ball: "widget-ball",
  panel: "widget-panel",
  insight: "widget-insight",
};

export default function WidgetApp({ kind }: { kind: WidgetKind }) {
  const label = labels[kind];
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<{ message: string; id: number } | null>(null);
  const [ballReceipt, setBallReceipt] = useState<WidgetReceiptPayload | null>(null);
  const [notice, setNotice] = useState<WidgetNoticePayload | null>(null);
  const [insightDetail, setInsightDetail] = useState<FragmentDetail | null>(null);
  const [insightLoading, setInsightLoading] = useState(false);
  const [insightError, setInsightError] = useState("");
  const [insightImageFailed, setInsightImageFailed] = useState(false);
  const [insightPinned, setInsightPinnedState] = useState(false);
  const [insightPinBusy, setInsightPinBusy] = useState(false);
  const insightToken = useRef(0);
  const insightVisible = useRef(true);
  const insightScroll = useRef<HTMLElement | null>(null);
  const composer = useRef<CaptureComposerHandle | null>(null);
  const draftPending = useRef<{ text: string } | null>(null);
  const feedbackId = useRef(0);

  const showError = useCallback((message: string) => {
    feedbackId.current += 1;
    setError({ message, id: feedbackId.current });
  }, []);

  const reportError = useCallback((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    showError(message);
    if (kind === "ball") setBallReceipt({ kind: "failed", message });
  }, [kind, showError]);

  const setComposer = useCallback((handle: CaptureComposerHandle | null) => {
    composer.current = handle;
    if (!handle) return;
    const pending = draftPending.current;
    draftPending.current = null;
    if (!pending) return;
    handle.loadDraft(pending);
  }, []);

  // 信息卡暂无精选管线：随机回看一条归档。纯本地读取，不读剪贴板、不经模型。
  // 随机用「先问 total，再按随机 offset 直取一条」，覆盖全部归档而不受后端 limit 上限 100 截断；
  // 共 3 次本地 IPC，不随库大小增长（翻页收全量 id 会是 1+N 次）。
  const mediaDir = useSettings((s) => s.config.mediaDir);
  const loadSettings = useSettings((s) => s.load);
  const loadInsight = useCallback(async () => {
    const token = ++insightToken.current;
    setInsightLoading(true);
    setInsightError("");
    setInsightImageFailed(false);
    try {
      const head = await getFragments({ layer: "archived", limit: 1, offset: 0 });
      if (token !== insightToken.current) return;
      if (!head.total) {
        setInsightDetail(null);
        return;
      }
      const offset = Math.floor(Math.random() * head.total);
      const page = offset === 0 ? head : await getFragments({ layer: "archived", limit: 1, offset });
      if (token !== insightToken.current) return;
      // 取数期间条目被清掉会让随机位落空，回落到位 0 而不是报「没有内容」。
      const pick = page.items[0] ?? head.items[0];
      if (!pick) {
        setInsightDetail(null);
        return;
      }
      const detail = await getFragment(pick.id);
      if (token !== insightToken.current) return;
      setInsightDetail(detail);
    } catch (cause) {
      if (token !== insightToken.current) return;
      // 手动换一条失败要留住正在看的那条，只把原因写在卡下，不白屏。
      setInsightError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (token === insightToken.current) setInsightLoading(false);
    }
  }, []);

  const startResize = (direction: ResizeDirection) => {
    void getCurrentWindow().startResizeDragging(direction).catch((cause: unknown) => {
      reportError(cause);
    });
  };

  // 球要"点一下开面板"、标题条要"拖动移动"，而 data-tauri-drag-region 按下即进原生
// 移动循环：手抖 1px 就变拖动、click 不产生；标题条内的按钮也会被它整块吞掉。
  // 于是自己判位移：超过阈值才算拖动，否则把点击留给 onClick。
  const dragOrigin = useRef<{ x: number; y: number } | null>(null);
  const dragMoved = useRef(false);

  const beginDrag = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    dragMoved.current = false;
    dragOrigin.current = { x: event.screenX, y: event.screenY };
  };

  // 标题条里的关闭键要能点，不能被当成拖动起点；球本身就是 button，不能套这条判断。
  const beginHeaderDrag = (event: React.PointerEvent) => {
    if ((event.target as HTMLElement).closest("button")) return;
    beginDrag(event);
  };

  const moveDrag = (event: React.PointerEvent) => {
    const origin = dragOrigin.current;
    if (!origin || dragMoved.current) return;
    if (Math.abs(event.screenX - origin.x) < 4 && Math.abs(event.screenY - origin.y) < 4) return;
    dragMoved.current = true;
    void getCurrentWindow().startDragging().catch((cause: unknown) => {
      reportError(cause);
    });
  };

  const endDrag = () => {
    dragOrigin.current = null;
  };

  const hideSelf = () => {
    void (kind === "panel" ? setWidgetPanelVisible(false) : setWidgetInsightVisible(false)).catch(
      (cause: unknown) => {
        reportError(cause);
      },
    );
  };

  useEffect(() => {
    document.documentElement.dataset.widget = kind;
    if (!isTauri()) {
      showError("请在 Smart Collector 桌面应用中打开");
      return () => { delete document.documentElement.dataset.widget; };
    }

    const win = getCurrentWindow();
    let cancelled = false;
    const stops: Array<() => void> = [];

    // ready 只代表 Rust 已创建窗口/原生样式。前端绝不 show/setFocus：
    // 是否可见、是否抢焦点由用户动作与 Rust 的 open_quick_capture 决定。
    void onWidgetReady((payload) => {
      if (!cancelled && payload.window === label) {
        setReady(true);
      }
    }).then((stop) => {
      if (cancelled) {
        stop();
        return;
      }
      stops.push(stop);
      if (kind !== "panel") void widgetReady().catch(reportError);
    }).catch(reportError);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      // Esc 只操作当前窗口；ball/panel/insight 各自独立，不连带隐藏别的悬浮窗。
      void (kind === "panel"
        ? setWidgetPanelVisible(false)
        : kind === "insight"
          ? setWidgetInsightVisible(false)
          : win.hide()
      ).catch((cause: unknown) => {
        reportError(cause);
      });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelled = true;
      stops.forEach((stop) => stop());
      window.removeEventListener("keydown", onKeyDown);
      delete document.documentElement.dataset.widget;
    };
  }, [kind, label, reportError, showError]);

  // 快录面板订阅草稿；onMounted 已就绪时立即填入，否则等表单挂载后再消费同一条投递。
  useEffect(() => {
    if (kind !== "panel") return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    const pending: Array<{ text: string }> = [];
    void onWidgetDraft((payload) => {
      if (cancelled) return;
      setError(null);
      setNotice(null);
      const issue = clipboardDraftIssue(payload.text, payload.readError);
      if (issue) {
        showError(issue);
        return;
      }
      const text = payload.text!;
      const count = Array.from(text).length;
      if (count > 200_000) {
        showError(`剪贴板内容 ${count} 字符，超过 20 万上限，未填入`);
        return;
      }
      if (payload.duplicate) {
        setNotice({
          level: "info",
          message: "剪贴板里的内容已经收过了（不会重复新建）",
        });
      }
      if (composer.current) {
        composer.current.loadDraft({ text });
      } else pending.push({ text });
    }).then((unlisten) => {
      if (cancelled) {
        unlisten();
        return;
      }
      stop = unlisten;
      const queued = pending.splice(0);
      for (const draft of queued) {
        if (composer.current) {
          composer.current.loadDraft(draft);
        } else draftPending.current = draft;
      }
      void widgetReady().catch((cause: unknown) => {
        if (!cancelled) reportError(cause);
      });
    }).catch(reportError);
    return () => {
      cancelled = true;
      stop?.();
      pending.length = 0;
    };
  }, [kind, reportError, showError]);

  useEffect(() => {
    if (kind !== "ball") return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    void onWidgetReceipt((payload) => {
      if (!cancelled) setBallReceipt(payload);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else stop = unlisten;
    }).catch(reportError);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [kind, reportError]);

  // 成功对勾 2 秒后自消；重复、无文本与失败反馈 5 秒后自消。
  useEffect(() => {
    if (!ballReceipt) return;
    const timer = window.setTimeout(
      () => setBallReceipt(null),
      ballReceipt.kind === "collected" ? 2000 : 5000,
    );
    return () => window.clearTimeout(timer);
  }, [ballReceipt]);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(null), 5000);
    return () => window.clearTimeout(timer);
  }, [error]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // 面板的原因条：失败态点球时由 show_widget_notice 发来；面板收起即清掉，避免下次打开留残条。
  useEffect(() => {
    if (kind !== "panel") return;
    let cancelled = false;
    let stopNotice: (() => void) | undefined;
    let stopVisibility: (() => void) | undefined;
    void onWidgetNotice((payload) => {
      if (!cancelled) setNotice(payload);
    })
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stopNotice = unlisten;
      })
      .catch(reportError);
    void onWidgetVisibility((payload) => {
      if (!cancelled && !payload.panel) setNotice(null);
    })
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stopVisibility = unlisten;
      })
      .catch(reportError);
    return () => {
      cancelled = true;
      stopNotice?.();
      stopVisibility?.();
    };
  }, [kind, reportError]);

  // 信息卡：挂载先取一条；之后每次从隐藏变可见（widget://visibility 的 insight false→true）换一条。
  // 面板显隐会广播同一事件，所以只在 insight 的上升沿触发，避免面板操作连带换卡。
  // mediaDir 由设置带来（图片走 asset 协议要拼生效目录），load 幂等且只在信息卡窗口触发一次 IPC。
  useEffect(() => {
    if (kind !== "insight") return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    // 先把设置（mediaDir）取到手再取第一条：否则首帧用空目录拼 asset URL，会把正常的图误报成读不到。
    void loadSettings()
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) void loadInsight();
      });
    void onWidgetVisibility((payload) => {
      const becameVisible = payload.insight && !insightVisible.current;
      insightVisible.current = payload.insight;
      if (!cancelled && becameVisible) void loadInsight();
    })
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stop = unlisten;
      })
      .catch(reportError);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [kind, loadInsight, loadSettings, reportError]);

  useEffect(() => {
    if (kind === "insight") insightScroll.current?.scrollTo({ top: 0 });
  }, [kind, insightDetail]);

  const onFragmentCreated = useCallback(async (id: string, _duplicate: boolean): Promise<void> => {
    // 提交命令已同步落库。先等本 webview 的 store 可定位，再清草稿/收起，避免用户看到假成功。
    initFragments();
    let detail = useFragments.getState().items.find((f) => f.id === id);
    if (!detail) {
      detail = await getFragment(id);
      useFragments.setState((state) => ({
        items: state.items.some((f) => f.id === id)
          ? state.items.map((f) => (f.id === id ? detail! : f))
          : [detail!, ...state.items],
      }));
    }
    return;
  }, []);

  const openCapture = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (dragMoved.current) {
      dragMoved.current = false;
      return;
    }
    if (event.detail > 1) return;
    setError(null);
    const receipt = ballReceipt;
    setBallReceipt(null);
    // 失败/重复/无文本态下，点球先看原因（打开面板顶部原因条，不读剪贴板）；看过即清态。
    if (receipt && receipt.kind !== "collected") {
      const level = receipt.kind === "duplicate" || receipt.kind === "no_text" ? "info" : "error";
      void showWidgetNotice(level, receipt.message).catch((cause: unknown) => {
        reportError(cause);
      });
      return;
    }
    void openQuickCapture("capture").catch((cause: unknown) => {
      reportError(cause);
    });
  };

  const openMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    void showWidgetMenu().catch((cause: unknown) => {
      reportError(cause);
    });
  };

  // 图片条目的正文只是 `【图片】<文件名>` 占位，有文件引用时剥掉再显示（与列表/详情同一口径）。
  const insightBody = insightDetail
    ? (insightDetail.mediaPath
        ? stripImageMarker(insightDetail.content, insightDetail.mediaPath)
        : insightDetail.content
      ).trim()
    : "";
  // 目录还没到手时不给 URL——拼出来的坏地址会触发 onError，把"还没读到目录"伪装成"图片丢了"。
  const insightImageSrc =
    insightDetail?.mediaPath && mediaDir ? imageSrc(insightDetail.mediaPath, mediaDir) : undefined;

  const toggleInsightPin = () => {
    if (insightPinBusy) return;
    setInsightPinBusy(true);
    void setInsightPinned(!insightPinned)
      .then((pinned) => setInsightPinnedState(pinned))
      .catch(reportError)
      .finally(() => setInsightPinBusy(false));
  };

  return (
    <main className="widget-probe" data-widget={kind}>
      {kind !== "ball" && <div className="widget-probe-surface" aria-hidden="true" />}
      {kind === "ball" ? (
        <button
          type="button"
          className={`widget-probe-ball ${ballReceipt?.kind === "failed" || ballReceipt?.kind === "empty" ? "widget-probe-ball-error" : ""}`}
          aria-label={
            ballReceipt
              ? ballReceipt.kind === "collected"
                ? ballReceipt.message
                : `${ballReceipt.message}，单击查看原因`
              : "打开快录"
          }
          title={
            ballReceipt
              ? ballReceipt.kind === "collected"
                ? `${ballReceipt.message} · 单击快录 · 右键菜单`
                : `${ballReceipt.message} · 单击查看原因 · 右键菜单`
              : "单击快录 · 右键菜单 · 拖动移动"
          }
          onPointerDown={beginDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onClick={openCapture}
          onContextMenu={openMenu}
        >
          {ballReceipt ? (
            <Icon
              name={
                ballReceipt.kind === "collected"
                  ? "Check"
                  : ballReceipt.kind === "failed" || ballReceipt.kind === "empty"
                    ? "TriangleAlert"
                    : "Info"
              }
              size={ballReceipt.kind === "collected" ? 24 : 22}
              strokeWidth={ballReceipt.kind === "collected" ? 3 : 2}
              className={ballReceipt.kind === "collected" ? "widget-probe-ball-check" : ""}
            />
          ) : (
            <AppMark size={26} />
          )}
          <span className="sr-only" aria-live="polite">{ballReceipt?.message}</span>
        </button>
      ) : (
        <div className="widget-probe-content">
          <header
            className="widget-probe-header"
            onPointerDown={beginHeaderDrag}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
          >
            <span className="widget-probe-dot" />
            <span>{kind === "panel" ? "快录面板" : "桌面信息卡"}</span>
            {!ready && <span className="text-[10px] text-hint">连接中</span>}
            <div className="widget-probe-actions">
              {kind === "insight" && (
                <button
                  type="button"
                  className={`widget-insight-pin${insightPinned ? " is-pinned" : ""}`}
                  aria-label={insightPinned ? "取消固定" : "固定到前方"}
                  title={insightPinned ? "取消固定" : "固定到前方"}
                  aria-pressed={insightPinned}
                  disabled={!ready || insightPinBusy}
                  onClick={toggleInsightPin}
                >
                  <Icon name="Pin" size={14} />
                </button>
              )}
              <button
                type="button"
                className="widget-probe-close"
                aria-label="隐藏窗口"
                title="隐藏（与 Esc 相同，草稿与尺寸保留）"
                onClick={hideSelf}
              >
                <Icon name="X" size={13} />
              </button>
            </div>
          </header>
          <section
            ref={insightScroll}
            className={`widget-probe-body${kind === "insight" ? " widget-insight-body" : ""}`}
          >
            {kind === "panel" && notice && (
              <div
                className={`widget-probe-notice${notice.level === "error" ? " widget-probe-notice-error" : ""}`}
                role="status"
              >
                <Icon name={notice.level === "error" ? "TriangleAlert" : "Info"} size={14} />
                <span className="widget-probe-notice-text">{notice.message}</span>
                <button
                  type="button"
                  className="widget-probe-notice-close"
                  aria-label="关闭提示"
                  onClick={() => setNotice(null)}
                >
                  <Icon name="X" size={12} />
                </button>
              </div>
            )}
            {kind === "panel" ? (
              <CaptureComposer
                compact
                onMounted={setComposer}
                onFragmentCreated={onFragmentCreated}
                onReceipt={(receipt) => {
                  if (receipt.kind === "err") return;
                  const duplicate = receipt.kind === "warn" && receipt.duplicate;
                  void sendWidgetReceipt(duplicate ? "duplicate" : "collected", receipt.fragmentId)
                    .then(() => {
                      if (!duplicate) {
                        void setWidgetPanelVisible(false).catch((cause: unknown) => {
                          reportError(cause);
                        });
                      }
                    })
                    .catch(reportError);
                }}
                submittingLabel="收集中"
                className="min-h-0"
              />
            ) : insightLoading && !insightDetail ? (
              <p className="widget-insight-state">正在读取归档…</p>
            ) : insightDetail ? (
              <article className="widget-insight-card">
                {insightDetail.title?.trim() ? (
                  <h2 className="widget-insight-title">{insightDetail.title}</h2>
                ) : null}
                {insightDetail.mediaPath ? (
                  insightImageSrc && !insightImageFailed ? (
                    <img
                      className="widget-insight-image"
                      src={insightImageSrc}
                      alt=""
                      onError={() => setInsightImageFailed(true)}
                    />
                  ) : (
                    <p className="widget-insight-image-failed">
                      图片暂时显示不了（文件可能被移走，或图片目录还没读到）。
                    </p>
                  )
                ) : null}
                {insightBody ? <p className="widget-insight-content">{insightBody}</p> : null}
                {insightError ? <p className="widget-probe-error">换个内容没成：{insightError}</p> : null}
              </article>
            ) : insightError ? (
              <div className="widget-insight-state">
                <strong>暂时读不到归档内容</strong>
                <span className="widget-insight-state-note">{insightError}</span>
              </div>
            ) : (
              <div className="widget-insight-empty">
                <strong>归档库里还没有内容</strong>
                <p>把缓冲区里值得留的条目放行到归档后，这里会随机回看其中一条；不读取剪贴板，也不自动收集。</p>
              </div>
            )}
            {error && <p className="widget-probe-error" role="status">{error.message}</p>}
          </section>
        {kind === "insight" && (
          <footer className="widget-insight-footer">
            <button
              type="button"
              className="widget-insight-refresh"
              aria-label="换个内容"
              title="从归档里随机再看一条"
              disabled={insightLoading || (!insightDetail && !insightError)}
              onClick={() => {
                void loadInsight();
              }}
            >
              <span>来自归档 · 换个内容</span>
              <Icon name="RefreshCw" size={13} />
            </button>
          </footer>
        )}
        </div>
      )}
      {kind !== "ball"
        && resizeHandles.map(({ direction, className }) => (
          <div
            key={direction}
            className={`widget-resize ${className}`}
            aria-hidden="true"
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              startResize(direction);
            }}
          />
        ))}
      <output className="sr-only" aria-live="polite">{label} {ready ? "ready" : "connecting"}</output>
    </main>
  );
}
