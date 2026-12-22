import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
} from "react";
import type { Skill } from "../types/ipc";
import { formatShortcut } from "../lib/shortcut";
import { formatBytes, imageFromDataTransfer, prepareImage, type ImagePayload } from "../lib/media";
import { imageUrlsFromHtml } from "../lib/url";
import { isTauri } from "../lib/invoke";
import { clipboardDraftIssue } from "../lib/clipboard";
import type { ClipboardDraftPayload } from "../lib/events";
import { useSettings } from "../stores/settings";
import { useSkills } from "../stores/skills";
import { useFragments } from "../stores/fragments";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

const MAX_LEN = 200_000;
const charCount = (text: string) => Array.from(text).length;
const LIVE = isTauri();

type CaptureReceipt = {
  kind: "ok" | "warn" | "err";
  text: string;
  fragmentId?: string;
  duplicate?: boolean;
};

export interface CaptureDraft {
  text: string;
  intent?: string;
}

export interface CaptureComposerHandle {
  loadDraft: (draft: CaptureDraft) => void;
}

export interface CaptureComposerProps {
  paste?: ClipboardDraftPayload | null;
  onPasteHandled?: () => void;
  onReceipt?: (receipt: CaptureReceipt) => void;
  onMounted?: (handle: CaptureComposerHandle | null) => void;
  onFragmentCreated?: (id: string, duplicate: boolean) => void | Promise<void>;
  compact?: boolean;
  submittingLabel?: string;
  className?: string;
}

/**
 * 主窗口与快录面板共用的收集表单。
 *
 * 提交闸必须在 await 之前同步置位：React 的 setState 不是同步重渲染，双击/键盘连按都可能
 * 在状态落 DOM 前再次进入 send。成功回执到手后才清空；失败/校验不通过时正文、附言、图片与
 * 技能一律留在原处。提交期间所有编辑入口冻结，提交回执仍就地显示。
 */
export const CaptureComposer = ({
  paste,
  onPasteHandled,
  onReceipt,
  onMounted,
  onFragmentCreated,
  compact = false,
  submittingLabel = "收进来",
  className = "",
}: CaptureComposerProps) => {
  const keepOriginal = useSettings((s) => s.config.keepOriginalImage);
  const pasteShortcut = useSettings((s) => s.config.pasteShortcut);
  const loadSettings = useSettings((s) => s.load);
  const skills = useSkills((s) => s.skills);
  const loadSkills = useSkills((s) => s.load);
  const submitText = useFragments((s) => s.submitText);
  const submitImage = useFragments((s) => s.submitImage);

  const [draft, setDraft] = useState("");
  const [intent, setIntent] = useState("");
  const [pendingImg, setPendingImg] = useState<ImagePayload | null>(null);
  const [picked, setPicked] = useState<Skill | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [submitMsg, setSubmitMsg] = useState<CaptureReceipt | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submitGuard = useRef(false);
  const mounted = useRef(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const intentRef = useRef<HTMLInputElement>(null);
  const caretPending = useRef(false);
  const pastePending = useRef(false);
  const pasteTaken = useRef<{ text: string | null } | null>(null);
  const imageRequest = useRef(0);
  const receiptRef = useRef(onReceipt);
  const fragmentCreatedRef = useRef(onFragmentCreated);
  const mountedCallback = useRef(onMounted);
  const submittingLabelRef = useRef(submittingLabel);
  const draftRef = useRef(draft);
  const intentStateRef = useRef(intent);
  const pendingImgRef = useRef(pendingImg);
  const pickedRef = useRef(picked);

  useEffect(() => { receiptRef.current = onReceipt; }, [onReceipt]);
  useEffect(() => { fragmentCreatedRef.current = onFragmentCreated; }, [onFragmentCreated]);
  useEffect(() => { mountedCallback.current = onMounted; }, [onMounted]);
  useEffect(() => { submittingLabelRef.current = submittingLabel; }, [submittingLabel]);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => { intentStateRef.current = intent; }, [intent]);
  useEffect(() => { pendingImgRef.current = pendingImg; }, [pendingImg]);
  useEffect(() => { pickedRef.current = picked; }, [picked]);

  useEffect(() => {
    mounted.current = true;
    void loadSkills();
    void loadSettings();
    return () => {
      mounted.current = false;
      imageRequest.current += 1;
    };
  }, [loadSkills, loadSettings]);

  const showReceipt = useCallback((receipt: CaptureReceipt) => {
    if (mounted.current) setSubmitMsg(receipt);
    if (receipt.kind === "err") receiptRef.current?.(receipt);
  }, []);

  const reportSubmitted = useCallback((receipt: CaptureReceipt) => {
    if (mounted.current) setSubmitMsg(receipt);
    receiptRef.current?.(receipt);
  }, []);

  const loadDraft = useCallback((value: CaptureDraft) => {
    if (submitGuard.current) return;
    const next = value.text;
    const joined = draftRef.current.trim() ? `${draftRef.current}\n${next}` : next;
    if (charCount(joined) > MAX_LEN) {
      showReceipt({ kind: "err", text: `草稿内容 ${charCount(joined)} 字符，超过 20 万上限，未填入` });
      return;
    }
    // 与加速键注入保持一致：已有正文时追加，不悄悄覆盖用户正在写的内容。
    setDraft(joined);
    draftRef.current = joined;
    setIntent((current) => current || value.intent || "");
    pastePending.current = true;
  }, [showReceipt]);

  useEffect(() => {
    mountedCallback.current?.({ loadDraft });
    return () => mountedCallback.current?.(null);
  }, [loadDraft]);

  const focusDraft = useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useLayoutEffect(() => {
    if (caretPending.current) {
      caretPending.current = false;
      const el = intentRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      return;
    }
    if (!pastePending.current) return;
    pastePending.current = false;
    focusDraft();
  });

  // 正文框随内容长高，最少约 3 行、最多约 8 行后内部滚动。
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 84), 224)}px`;
  }, [draft, compact]);

  useEffect(() => {
    if (!submitMsg) return;
    const t = setTimeout(() => setSubmitMsg(null), submitMsg.kind === "ok" ? 4000 : 5000);
    return () => clearTimeout(t);
  }, [submitMsg]);

  // 加速键与悬浮球只填草稿；同一次投递在 StrictMode 双跑/父组件重渲染时只消费一遍。
  useEffect(() => {
    if (!paste || paste === pasteTaken.current) return;
    pasteTaken.current = paste;
    onPasteHandled?.();
    const text = paste.text;
    const issue = clipboardDraftIssue(text, paste.readError);
    if (issue || text === null) {
      showReceipt({ kind: "warn", text: issue ?? "剪贴板里没有可读取的文本" });
      return;
    }
    if (charCount(text) > MAX_LEN) {
      showReceipt({ kind: "err", text: `剪贴板内容 ${charCount(text)} 字符，超过 20 万上限，未填入` });
      return;
    }
    loadDraft({ text });
  }, [paste, onPasteHandled, loadDraft, showReceipt]);

  const atQuery = /(^|\s)@(\S*)$/.exec(intent);
  const suggestions = atQuery
    ? skills.filter((s) => s.trigger !== "auto" && s.name.includes(atQuery[2]))
    : [];
  const pickable = skills.filter((s) => s.trigger !== "auto");

  const pickSkill = (s: Skill) => {
    if (submitGuard.current) return;
    setIntent((v) => v.replace(/(^|\s)@\S*$/, "$1").replace(/\s+$/, " "));
    setPicked((p) => (p?.id === s.id ? null : s));
    setSkillsOpen(false);
    intentRef.current?.focus();
  };

  const handOffAt = (el: HTMLTextAreaElement) => {
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    return !before || /\s$/.test(before);
  };

  const attachImage = async (file: File) => {
    if (submitGuard.current) return;
    const request = ++imageRequest.current;
    try {
      const image = await prepareImage(file, keepOriginal);
      if (mounted.current && !submitGuard.current && request === imageRequest.current)
        setPendingImg(image);
    } catch (e) {
      if (mounted.current && request === imageRequest.current)
        showReceipt({ kind: "err", text: e instanceof Error ? e.message : "这张图没能读进来，换一张试试" });
    }
  };

  const onPasteRich = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (submitGuard.current) {
      e.preventDefault();
      return;
    }
    // 图片字节先进待收槽；同一次粘贴里的文字仍交给浏览器默认行为，用户可先补附言。
    const file = imageFromDataTransfer(e.clipboardData);
    if (file) {
      void attachImage(file);
      return;
    }
    const urls = imageUrlsFromHtml(e.clipboardData.getData("text/html"));
    if (!urls.length) return;
    e.preventDefault();
    const el = e.currentTarget;
    const text = e.clipboardData.getData("text/plain");
    const from = el.selectionStart ?? draft.length;
    const to = el.selectionEnd ?? from;
    const pasted = draft.slice(0, from) + text + draft.slice(to);
    const extra = urls.filter((u) => !pasted.includes(u));
    if (!extra.length) {
      setDraft(pasted);
      return;
    }
    const block = extra.join("\n");
    const next = `${pasted.trimEnd()}\n\n${block}`;
    if (charCount(next) > MAX_LEN) {
      setDraft(pasted);
      showReceipt({ kind: "warn", text: "接图链会超过 20 万字符上限，只贴进了文字部分" });
      return;
    }
    setDraft(next);
    setSubmitMsg({ kind: "ok", text: `另存了 ${extra.length} 个图片地址（在正文末尾，用不上可删）` });
  };

  const send = async () => {
    // 同步 ref 闸先于任何 await/校验，连按 Ctrl+Enter 也只会发起一次。
    if (submitGuard.current) return;
    submitGuard.current = true;
    setSubmitting(true);
    setSubmitMsg(null);
    const content = draftRef.current.trim();
    const img = pendingImgRef.current;
    const selected = pickedRef.current;

    const releaseSubmit = () => {
      submitGuard.current = false;
      if (mounted.current) setSubmitting(false);
    };

    if (!content && !img) {
      showReceipt({ kind: "err", text: "内容还是空的，先粘贴或输入一点" });
      releaseSubmit();
      return;
    }
    if (charCount(content) > MAX_LEN) {
      showReceipt({ kind: "err", text: `内容超长 ${charCount(content)} 字符（上限 20 万）` });
      releaseSubmit();
      return;
    }

    const note = intentStateRef.current.trim().replace(/(^|\s)@\S*$/, "$1").trim();
    const merged = !!img && !!content;
    let result: { id: string; duplicate: boolean } | null = null;
    try {
      if (img) {
        result = await submitImage(img.data, {
          note: note || undefined,
          content: content || undefined,
          skills: selected ? [selected] : [],
        });
        if (!result) {
          showReceipt({
            kind: "err",
            text: merged
              ? "没收下，图和文字都还在这里，可以再试一次"
              : "图片收下失败了，缩略图和文字都还在这里，可以再试一次",
          });
          releaseSubmit();
          return;
        }
      } else {
        result = await submitText(content, { note: note || undefined, skills: selected ? [selected] : [] });
        if (!result) {
          showReceipt({ kind: "err", text: "收下失败了，内容已保留，可以再试一次" });
          releaseSubmit();
          return;
        }
      }
    } catch {
      // store 正常已吞错并返回 null；兜底住意外异常，同样保留全部草稿。
      showReceipt({ kind: "err", text: "收下失败了，内容已保留，可以再试一次" });
      releaseSubmit();
      return;
    }

    // 提交命令的成功回执即入库真源；详情刷新失败不能把已成功的图片重新送回提交。
    let refreshFailed = false;
    if (result && fragmentCreatedRef.current) {
      try {
        await fragmentCreatedRef.current(result.id, result.duplicate);
      } catch {
        refreshFailed = true;
      }
    }

    // 只有真实提交回执返回后才清空，外部面板也只在此时收到成功回执并收起。
    setDraft("");
    setIntent("");
    setPendingImg(null);
    setPicked(null);
    setSkillsOpen(false);
    draftRef.current = "";
    intentStateRef.current = "";
    pendingImgRef.current = null;
    pickedRef.current = null;

    const parts: string[] = [];
    if (merged)
      parts.push("图与文已合成一条收进碎片区 · 文字部分后台自动加工，图片仍原样存、不经模型");
    else if (img) parts.push("图片已原样收藏 · 不经模型，只按附言与时间查找");
    else if (result)
      parts.push(result.duplicate
        ? "这条文字之前收过了（已定位，未重复新建）"
        : "文字已收进碎片区 · 后台自动加工中");
    if (img && !content && selected) parts.push("图片不经模型，再加工技能未应用");
    if (refreshFailed) parts.push("碎片区刷新未完成，请打开碎片区查看");
    // 成功/重复回执只来自这次提交；粘贴图片地址等 informational 提示不会让外部面板收起。
    reportSubmitted({
      kind: !merged && result?.duplicate ? "warn" : "ok",
      text: parts.join("；"),
      fragmentId: result?.id,
      duplicate: result?.duplicate,
    });
    releaseSubmit();
  };

  return (
    <section
      aria-busy={submitting}
      aria-label="快录收集"
      className={`${compact ? "flex h-full min-h-0 flex-col" : "md-elev rounded-2xl bg-card p-5"} ${className}`}
    >
      {pendingImg && (
        <div className="caption-in mb-2 flex items-center gap-2.5 rounded-lg bg-surface-high/40 p-2">
          <img
            src={pendingImg.data}
            alt="待收藏图片的预览"
            className="h-14 w-14 shrink-0 rounded-md object-cover"
          />
          <div className="min-w-0 flex-1 text-xs">
            <p className="truncate font-medium text-on-surface">
              图片 · {formatBytes(pendingImg.bytes)}
              {pendingImg.compressed && " · 已压缩（超过 5MB）"}
            </p>
            <p className="mt-0.5 text-hint">原样收藏，不经模型；不写附言的话，日后只能按时间找它。</p>
          </div>
          <button
            type="button"
            className="md-press shrink-0 rounded-full p-1.5 text-hint hover:text-on-surface disabled:opacity-40"
            onClick={() => setPendingImg(null)}
            disabled={submitting}
            title="不要这张图"
            aria-label="移除待收藏的图片"
          >
            <Icon name="X" size={14} />
          </button>
        </div>
      )}
      <textarea
        ref={taRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onPaste={onPasteRich}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void send();
            return;
          }
          if (e.key === "@" && !submitting && handOffAt(e.currentTarget)) {
            e.preventDefault();
            caretPending.current = true;
            setIntent((v) => (v && !/\s$/.test(v) ? `${v} @` : `${v}@`));
          }
        }}
        rows={3}
        readOnly={submitting}
        aria-disabled={submitting}
        placeholder="粘贴文本、链接或图片，或直接输入想法…"
        className={`${compact ? "min-h-[76px] flex-1" : ""} w-full resize-none overflow-y-auto bg-transparent text-sm leading-relaxed outline-none placeholder:text-hint read-only:opacity-70`}
      />

      <div className={`${compact ? "mt-2.5 shrink-0" : "mt-2.5"} relative border-t border-outline-variant/60 pt-2.5`}>
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-surface-high px-3 py-1.5 transition-shadow ease-emph focus-within:ring-1 focus-within:ring-primary/40">
            <span className="shrink-0 text-sm text-hint">附言</span>
            <input
              ref={intentRef}
              value={intent}
              onChange={(e) => setIntent(e.target.value)}
              onKeyDown={(e) => {
                if (submitting) return;
                if (e.key === "Enter" && suggestions.length) {
                  e.preventDefault();
                  pickSkill(suggestions[0]);
                }
              }}
              readOnly={submitting}
              aria-disabled={submitting}
              placeholder="给这条碎片补一句，或输入 @ 指定再加工技能"
              className="min-w-0 flex-1 bg-transparent text-sm text-on-surface outline-none placeholder:text-hint read-only:opacity-70"
            />
          </div>
          <Button
            onClick={() => void send()}
            icon={submitting ? "Loader2" : "Inbox"}
            disabled={submitting}
            className={`shrink-0 px-4 ${submitting ? "[&_svg]:animate-spin" : ""}`}
          >
            {submitting ? submittingLabelRef.current : "收进来"}
          </Button>
        </div>

        {pickable.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSkillsOpen((v) => !v)}
              disabled={submitting}
              aria-expanded={skillsOpen}
              title={picked ? `已选再加工技能：${picked.name}（点击展开可改）` : "附加再加工技能（可选）"}
              className={`md-press inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs disabled:opacity-40 ${
                picked
                  ? "bg-primary/15 font-medium text-primary"
                  : "text-hint hover:bg-surface-high hover:text-on-surface"
              }`}
            >
              <Icon name="Sparkles" size={12} />
              {picked ? picked.name : "＋ 技能"}
              <Icon name="ChevronDown" size={12} className={skillsOpen ? "rotate-180" : ""} />
            </button>
            {skillsOpen && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setPicked(null);
                    setSkillsOpen(false);
                  }}
                  disabled={submitting}
                  aria-pressed={picked === null}
                  title="不加附加技能：正文按默认流水线自动摘要"
                  className={`md-press inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs disabled:opacity-40 ${
                    picked === null
                      ? "bg-primary/15 font-medium text-primary"
                      : "text-hint hover:bg-surface-high hover:text-on-surface"
                  }`}
                >
                  <Icon name="AlignLeft" size={12} /> 仅摘要
                </button>
                {pickable.map((s) => {
                  const on = picked?.id === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => pickSkill(s)}
                      disabled={submitting}
                      aria-pressed={on}
                      title={`附加再加工技能：${s.name}`}
                      className={`md-press inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs disabled:opacity-40 ${
                        on
                          ? "bg-primary/15 font-medium text-primary"
                          : "text-hint hover:bg-surface-high hover:text-on-surface"
                      }`}
                    >
                      <Icon name="Sparkles" size={12} /> {s.name}
                    </button>
                  );
                })}
              </>
            )}
          </div>
        )}

        {!submitting && suggestions.length > 0 && (
          <ul className="caption-in absolute left-2 right-2 top-full z-20 mt-1 max-h-60 origin-top overflow-y-auto rounded-lg border border-outline-variant bg-card py-1 text-sm shadow-e2">
            {suggestions.map((s) => {
              const on = picked?.id === s.id;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => pickSkill(s)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors ease-emph hover:bg-surface-high"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Icon name={on ? "Check" : "Sparkles"} size={13} className={on ? "text-primary" : "text-hint"} />
                      <span className={`truncate ${on ? "text-primary" : "text-on-surface"}`}>{s.name}</span>
                    </span>
                    <span className="text-xs text-hint">{s.trigger === "at" ? "@指令" : "快捷"}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className={`${compact ? "shrink-0" : ""} ${submitMsg ? "h-5" : ""}`} aria-live="polite">
        {submitMsg && (
          <p
            key={submitMsg.text}
            className={`caption-in inline-flex max-w-full items-center gap-1 truncate text-xs ${
              submitMsg.kind === "ok" ? "text-success" : submitMsg.kind === "warn" ? "text-on-surface-variant" : "text-error"
            }`}
          >
            <Icon
              name={submitMsg.kind === "err" ? "TriangleAlert" : submitMsg.kind === "warn" ? "Info" : "Check"}
              size={13}
            />
            {submitMsg.text}
          </p>
        )}
      </div>
      {compact && (
        <p className="mt-1 shrink-0 text-[10px] leading-relaxed text-hint">
          Ctrl+Enter 收集 · @ 附加技能{compact && LIVE ? ` · ${formatShortcut(pasteShortcut)} 粘贴剪贴板` : ""}
        </p>
      )}
    </section>
  );
};
