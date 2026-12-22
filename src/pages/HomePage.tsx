import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FragmentDetail, Layer, WeekDigest } from "../types/ipc";
import { CATEGORIES, MEDIA_TYPES, MEDIA_TYPE_LABEL, STATUS_LABEL } from "../types/enums";
import type { FragmentStatus } from "../types/ipc";
import { toSummary } from "../lib/mock";
import { getWeekDigest, isTauri } from "../lib/invoke";
import { useFragments } from "../stores/fragments";
import { useSettings, useLlmReady, useLlmDisabled } from "../stores/settings";
import { formatShortcut } from "../lib/shortcut";
import type { ClipboardDraftPayload } from "../lib/events";
import { CaptureComposer } from "../components/CaptureComposer";
import { FragmentCard } from "../components/FragmentCard";
import { BackToTop } from "../components/BackToTop";
import { BatchBar } from "../components/BatchBar";
import { useSelection } from "../hooks/useSelection";
import { useKeyboardReview } from "../hooks/useKeyboardReview";
import { ConfirmDialog } from "../components/ui/dialog";
import { toast } from "../components/ui/toast";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { Icon } from "../components/ui/icon";

const DAY_MS = 86_400_000;
const LIVE = isTauri();
// 缓冲区只暴露"需要再动手"的两种状态：完成/在途是常态，不必占一枚 chip（剃刀）。
// skipped 可筛是批次2 闸门的找回入口——被判低价值的条目混在缓冲区分不出。
const BUFFER_STATUSES: FragmentStatus[] = ["skipped", "failed"];

function dateLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "日期未知";
  const today = new Date();
  const days = Math.floor(
    (new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      DAY_MS,
  );
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
  const suffix = `周${weekday}`;
  if (days === 0) return `今天 · ${md} ${suffix}`;
  if (days === 1) return `昨天 · ${md} ${suffix}`;
  return `${md} ${suffix}`;
}

const dayKey = (iso: string) => iso.slice(0, 10);

// 本周回顾导语（后端 insight）尾部带一句「待分拣还有 N 条」/「待分拣里攒着 N 条」，与右侧
// 「开始整理」旁的待整理数是同一件事、却两个数据源（后端全库 pending vs 前端 triageCount）。
// 展示时剥掉这句，把待整理数唯一地交给动作区（按钮真正作用的那个数）。措辞源 commands/curation.rs
// ::week_insight；万一后端改词这里没匹配上，最坏退化成旧的双数并列，不崩、不丢信息。
const recapLine = (insight: string) =>
  insight.replace(/[，,]?待分拣(?:还有|里攒着)\s*\d+\s*条。?/g, "").trim();

/** 周回顾卡片的数据形状：done=人工放行+丢弃的"已分拣"总数（两种模式归一到此）。 */
type WeekView = { done: number; auto: number; trashed: number; insight: string };
// 老化：0 天不透明，14 天淡至 0.4（缓冲区不显示倒计时，只用视觉表达停留）。
// 量化到 0.001：原始值随 Date.now() 每帧微漂，逐字比较会让 memo 化的行每次父渲染都失配；
// 0.001 一档约 33 分钟才跳一次，肉眼无差，又能让 dim 作为稳定 prop 命中 memo。
const ageDim = (iso: string) => {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 1;
  const days = (Date.now() - t) / DAY_MS;
  return Math.round(Math.max(0.4, Math.min(1, 1 - (days / 14) * 0.6)) * 1000) / 1000;
};

/**
 * 缓冲区单行：item 与回调都在行内稳定化，未变化的条目可直接命中 memo。
 * 多选态整卡点击=勾选、done/skipped 才给放行、多选态隐藏放行/丢弃。
 */
const BufferRow = memo(function BufferRow({
  f,
  dim,
  fresh,
  leaving,
  selectable,
  selected,
  active,
  cursor,
  onToggle,
  onOpen,
  withLeave,
  archive,
  trash,
}: {
  f: FragmentDetail;
  dim: number;
  fresh: boolean;
  leaving: boolean;
  selectable: boolean;
  selected: boolean;
  active: boolean;
  cursor: boolean;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  withLeave: (id: string, commit: (id: string) => void) => void;
  archive: (id: string) => void;
  trash: (id: string) => void;
}) {
  const item = useMemo(() => toSummary(f), [f]);
  const onClick = useCallback(
    () => (selectable ? onToggle(f.id) : onOpen(f.id)),
    [selectable, onToggle, onOpen, f.id],
  );
  const onArchive = useCallback(() => withLeave(f.id, archive), [withLeave, archive, f.id]);
  const onTrash = useCallback(() => withLeave(f.id, trash), [withLeave, trash, f.id]);
  return (
    <div
      data-frag={f.id}
      className={`border-l-2 pl-4 ${cursor ? "border-primary" : "border-outline-variant"}`}
    >
      <FragmentCard
        item={item}
        dim={dim}
        fresh={fresh}
        leaving={leaving}
        selectable={selectable}
        selected={selected}
        active={active}
        onClick={onClick}
        onArchive={!selectable ? onArchive : undefined}
        onTrash={!selectable ? onTrash : undefined}
      />
    </div>
  );
});

export function HomePage({
  onOpen,
  activeId,
  paste,
  onPasteHandled,
}: {
  onOpen: (id: string) => void;
  activeId?: string | null;
  paste?: ClipboardDraftPayload | null;
  onPasteHandled?: () => void;
}) {
  // 逐字段订阅，避免在途表/待加工标记变化时重渲染整个列表。
  const items = useFragments((s) => s.items);
  const loading = useFragments((s) => s.loading);
  const filters = useFragments((s) => s.filters);
  const pickedSkills = useFragments((s) => s.pickedSkills);
  const setFilters = useFragments((s) => s.setFilters);
  const resetFilters = useFragments((s) => s.resetFilters);
  const archive = useFragments((s) => s.archive);
  const trash = useFragments((s) => s.trash);
  const setLayer = useFragments((s) => s.setLayer);
  const [triage, setTriage] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(() => new Set());
  const [justId, setJustId] = useState<string | null>(null);
  const [celebrate, setCelebrate] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const loadSettings = useSettings((s) => s.load);
  const pasteShortcut = useSettings((s) => s.config.pasteShortcut);
  useEffect(() => { void loadSettings(); }, [loadSettings]);
  const TIPS_KEY = "sc.home.tips.dismissed";
  const [dismissedTips, setDismissedTips] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(TIPS_KEY);
      const value = raw ? JSON.parse(raw) : [];
      return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [tipSeed] = useState(() => Math.random());
  const tips = useMemo(() => {
    const pool = [{
      key: "capture-shortcuts",
      text: LIVE
        ? `Ctrl+Enter 收集 · @ 附加技能 · ${formatShortcut(pasteShortcut)} 粘贴剪贴板`
        : "Ctrl+Enter 收集 · @ 附加技能",
    }];
    const available = pool.filter((t) => !dismissedTips.includes(t.key));
    return available.length ? available[Math.floor(tipSeed * available.length)] : null;
  }, [pasteShortcut, dismissedTips, tipSeed]);
  const dismissTip = (key: string) => {
    const next = [...dismissedTips, key];
    setDismissedTips(next);
    try { localStorage.setItem(TIPS_KEY, JSON.stringify(next)); } catch { /* 隐私模式 */ }
  };

  useEffect(() => {
    if (!justId) return;
    const t = setTimeout(() => setJustId(null), 1300);
    return () => clearTimeout(t);
  }, [justId]);
  useEffect(() => {
    if (!celebrate) return;
    const t = setTimeout(() => setCelebrate(false), 2600);
    return () => clearTimeout(t);
  }, [celebrate]);

  const onFragmentCreated = useCallback((id: string, duplicate: boolean) => {
    setJustId(id);
    if (duplicate) {
      const el = document.querySelector<HTMLElement>(`[data-frag="${id}"]`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  // 放行/丢弃：先播退场动效（200ms）再落库——动作的被动确认由"卡片滑走 + 计数减少"承载。
  // leaving 类在 commit 后仍保留：LIVE 下 upsert 回执尚未到，此刻解除会让卡片闪回一下。
  // 成功路径随 store 更新即卸载；1.6s 兜底仅用于提交失败时让卡片可见地回位。
  const withLeave = useCallback((id: string, commit: (id: string) => void) => {
    setLeaving((s) => new Set(s).add(id));
    setTimeout(() => commit(id), 200);
    setTimeout(() => {
      setLeaving((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    }, 1600);
  }, []);

  // 键盘 Del 比鼠标点「丢弃」更容易误触，故即便点进回收站可恢复，也单独加一道确认。
  const [delId, setDelId] = useState<string | null>(null);

  // 批量裁决（#72）：选中集合本页各自管理，切换页面/进详情即卸载复位。
  const sel = useSelection();
  const [batchDiscard, setBatchDiscard] = useState(false); // 批量丢弃是破坏性动作 → 二次确认

  // 应用到选中的缓冲区条目：逐条改层、清空选择，再发**一条**汇总提示（批次31：批量只占一条队列，
  // 撤销 best-effort 逐条改回 buffer）。单条放行/丢弃的确认由 store 的 archive/trash 各自发岛提示；
  // 这里走 setLayer（静默批量原语）故自己补汇总文案，避免 N 条各弹一次刷屏。
  const runBatch = (to: Layer) => {
    const targets = items.filter((f) => f.layer === "buffer" && sel.has(f.id));
    if (!targets.length) return;
    const ids = targets.map((t) => t.id);
    ids.forEach((id) => setLayer(id, to));
    sel.clear();
    const undo = () => ids.forEach((id) => setLayer(id, "buffer"));
    toast(
      to === "archived" ? `已归档 ${ids.length} 条` : `已移入回收站 ${ids.length} 条`,
      "info",
      { label: "撤销", onClick: undo },
    );
  };

  const buffer = useMemo(() => {
    const list = items
      .filter((f) => f.layer === "buffer")
      .filter(
        (f) =>
          (filters.category === "all" ||
            f.result?.category === filters.category) &&
          (filters.mediaType === "all" || f.mediaType === filters.mediaType) &&
          (filters.status === "all" || f.status === filters.status) &&
          (!filters.tag || (f.result?.tags ?? []).includes(filters.tag)) &&
          (!filters.pendingOnly || (pickedSkills[f.id]?.length ?? 0) > 0) &&
          (!triage || (!f.reviewed && (f.status === "done" || f.status === "skipped"))),
      );
    return list.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }, [items, filters, pickedSkills, triage]);

  // 键盘流分拣（#80）：焦点只在"当前看到的"这条列表上移动；并置态下右栏就地跟随，
  // 多选态下移动不抢右栏、Space 勾选、Shift+移动连选区间、Ctrl/Cmd+A 全选、Del 丢弃（弹确认）。
  const visibleIds = useMemo(() => buffer.map((f) => f.id), [buffer]);
  const { cursorId } = useKeyboardReview({
    ids: visibleIds,
    mode: sel.mode,
    open: onOpen,
    toggle: (id) => {
      if (!sel.mode) sel.setMode(true);
      sel.toggle(id);
    },
    selectRange: sel.addMany,
    selectAll: (ids) => {
      sel.setMode(true); // 全选不进多选态就是往一个不显示的集合里写——勾选框根本不渲染
      sel.selectAll(ids);
    },
    requestDelete: (id) => setDelId(id),
    // activeId 非空 ⇒ 列表与详情正并置（窄档下详情会整页替换、本组件根本不挂载）→ 焦点移动可带动右栏。
    follow: activeId != null,
    activeId,
  });

  // 按日期分组（保持组间新→旧）
  const groups = useMemo(() => {
    const out: { key: string; label: string; items: FragmentDetail[] }[] = [];
    for (const f of buffer) {
      const k = dayKey(f.createdAt);
      const last = out[out.length - 1];
      if (last && last.key === k) last.items.push(f);
      else out.push({ key: k, label: dateLabel(f.createdAt), items: [f] });
    }
    return out;
  }, [buffer]);

  // 「碎片区 N 条」= 缓冲区里等你裁决（放行/丢弃）的条目。done 与 skipped 都算：
  // skipped 是被闸门挡下（低价值/含隐私）或图片原样收藏那批，卡片照旧显示放行/丢弃、照旧要你拍板，
  // 把它排除在外会让"碎片区 N 条"这个数字骗人。failed 不算——它只能重试或丢弃，不是"分拣"。
  const triageCount = items.filter(
    (f) =>
      f.layer === "buffer" &&
      !f.reviewed &&
      (f.status === "done" || f.status === "skipped"),
  ).length;
  // 在途：缓冲区里仍在排队/加工（pending/running）的条数——提交后立刻可见的诚实计数。
  // 但未配置模型/密钥时 worker 永不领任务，pending 是"永远不会来的加工"，不能谎报"加工中"（批次28 §5）。
  const llmReady = useLlmReady();
  const llmDisabled = useLlmDisabled();
  const inflight = llmReady === false ? 0 : items.filter(
    (f) => f.layer === "buffer" && (f.status === "pending" || f.status === "running"),
  ).length;
  // 整理模式下理完（碎片区归零）→ 自动退出并给一次轻庆祝。顺带消除"退出按钮消失导致卡死"。
  useEffect(() => {
    if (triage && triageCount === 0) {
      setTriage(false);
      setCelebrate(true);
    }
  }, [triage, triageCount]);
  // 周 digest（火花回路）：本周分拣动作的轻量回顾 + 一句数据推导语。不催办、不打分。
  // LIVE 必须由后端算：items 只是加载进来的当前页，本地数会漏掉未加载的历史动作。
  const [weekDigest, setWeekDigest] = useState<WeekDigest | null>(null);
  const digestReq = useRef(0);
  useEffect(() => {
    if (!LIVE) return;
    const seq = ++digestReq.current;
    getWeekDigest()
      .then((d) => {
        if (seq === digestReq.current) setWeekDigest(d);
      })
      .catch(() => {
        /* 周回顾读不到就不显示，不打扰 */
      });
  }, [items]);

  const mockDigest = useMemo<WeekView | null>(() => {
    if (LIVE) return null; // 真实模式不等本地算，等后端回执
    const weekAgo = Date.now() - 7 * DAY_MS;
    const inWeek = (iso?: string) =>
      iso != null && new Date(iso).getTime() >= weekAgo;
    const archived = items.filter(
      (f) => f.layer === "archived" && inWeek(f.updatedAt),
    );
    const auto = archived.filter((f) => f.archivedBy === "auto").length;
    const manual = archived.length - auto;
    const trashed = items.filter((f) =>
      f.layer === "trash" ? inWeek(f.trashedAt ?? f.updatedAt) : false,
    ).length;
    const counts = new Map<string, number>();
    for (const f of archived) {
      const c = f.result?.category;
      if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    const done = manual + trashed;
    let insight: string;
    if (done === 0 && auto === 0)
      insight = "本周还没有分拣记录。碎片区里的东西攒着也无妨，有空再理。";
    else if (top)
      insight = `本周你归档最多的是「${top[0]}」（${top[1]} 条）——这条线要不要开个专档？`;
    else insight = "本周的分拣比较分散，没有明显集中的主题。";
    return { done, auto, trashed, insight };
  }, [items]);

  const digest: WeekView | null =
    LIVE && weekDigest
      ? {
          done: weekDigest.sorted + weekDigest.trashed,
          auto: weekDigest.autoArchived,
          trashed: weekDigest.trashed,
          insight: weekDigest.insight,
        }
      : mockDigest;

  // 理完庆祝用的本周归档数：口径与周回顾一致（LIVE 用后端全库计量，mock 用已加载的 items 估算）。
  const archivedWeek =
    LIVE && weekDigest
      ? weekDigest.sorted + weekDigest.autoArchived
      : items.filter(
          (f) =>
            f.layer === "archived" &&
            Date.now() - new Date(f.updatedAt).getTime() < 7 * DAY_MS,
        ).length;

  // 「待加工」总数：缓冲区里勾了技能、尚未点跑的条数——独立于其它筛选维度，就是"还有几条等你点技能"。
  const pendingCount = items.filter(
    (f) => f.layer === "buffer" && (pickedSkills[f.id]?.length ?? 0) > 0,
  ).length;

  const filterActive =
    filters.category !== "all" || filters.mediaType !== "all" || filters.status !== "all" || filters.tag !== null || filters.pendingOnly;

  return (
    // 外层相对定位列（居中、限宽、填满高度）承载「回到顶部」浮标；内层才是真正滚动的列。
    // 若把浮标放进滚动列内，absolute 会随内容一起滚走——它必须挂在非滚动的相对父上，
    // 才能像网页 top 按钮那样钉在列的右下角（与详情页 BackToTop 同构）。
    <div className="relative mx-auto h-full w-full max-w-3xl">
      <div ref={scrollRef} className="flex h-full flex-col gap-5 overflow-y-auto px-6 py-6">
      <CaptureComposer
        paste={paste}
        onPasteHandled={onPasteHandled}
        onFragmentCreated={onFragmentCreated}
      />

      {/* 收集框下方一行：左侧「Tips」轮换提示（可关闭，关闭后不再出现，见 readDismissedTips），
          右侧无 key/在途状态徽标。二者语义不同故分开渲染——徽标是诚实状态（P0 文案即契约），
          不随 Tips 关闭而消失。-mt-2 抵掉父级 gap，把整行拉近收集框、归属清晰。 */}
      <div className="-mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-hint">
        {tips && (
          <span className="inline-flex items-center gap-1">
            <span className="font-semibold text-on-surface-variant">Tips：</span>
            <span>{tips.text}</span>
            <button
              type="button"
              onClick={() => dismissTip(tips.key)}
              aria-label="关闭此提示"
              title="关闭后不再显示"
              className="md-press -mr-1 inline-flex cursor-pointer items-center rounded-full p-0.5 hover:bg-surface-high hover:text-on-surface"
            >
              <Icon name="X" size={12} />
            </button>
          </span>
        )}
        {llmReady === false ? (
          // 批次28 §5：无 key/未配模型时 worker 永不领任务，pending 不是"在途"而是"不会来的加工"——
          // 不发脉冲忙态，改一条静态琥珀提示把真实后果说清（文案即契约，P0 诚实）。
          // 总开关关闭是另一种"不会来"：配置还在、只是被用户关了，文案须与"未配置"区分。
          <span className="inline-flex items-center gap-1 rounded-full bg-warn-container px-2 py-0.5 font-medium text-on-warn-container">
            <Icon name="Info" size={12} />
            {llmDisabled
              ? "大模型已关闭：内容原样保存，不会自动加工"
              : "未配置模型：内容原样保存，不会自动加工"}
          </span>
        ) : (
          inflight > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-info-container px-2 py-0.5 font-medium text-on-info-container">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-info" />
              后台加工中 {inflight}
            </span>
          )
        )}
      </div>

      {/* 碎片区动作 + 本周回顾：**一个模块、主次两栏**（LIVE 反馈：原两浮块中间空挡过大、
          「碎片区 N 条」重复呈现；上一版把两段文案并排又成了无层级的文字堆——长句最响、主操作反而最弱）。
          重排原则（M3 + 桌面 UX「最重要的东西最显眼」）：
          · 右栏=本页主操作，整块唯一的饱和色（实心「开始整理」）+ 其作用对象的待整理数（中性粗体，
            眼动落点先看到数字再看到动词）；
          · 左栏=本周回顾，降为次要：小字、柔化色、✨ 起头，剥掉与右栏同源的待整理尾句（见 recapLine），
            只留过去一周的回望，与右栏的「此刻待办」在时间与语义上分开；
          · A 批：整块 bg-card+md-elev 浮起、不描边；窄态 flex-wrap 让两栏各自折行不互相挤压。 */}
      <section className="md-elev flex flex-wrap items-center justify-between gap-x-8 gap-y-3 rounded-2xl bg-card px-5 py-3.5">
        <p className="flex min-w-0 flex-1 items-center gap-2 text-xs leading-relaxed text-hint">
          {triage ? (
            <span>整理模式 · 逐条放行或丢弃，理完自动退出</span>
          ) : digest ? (
            <>
              <Icon name="Sparkles" size={13} className="shrink-0 text-primary/70" />
              <span>{recapLine(digest.insight) || "本周还没有分拣动作。"}</span>
            </>
          ) : (
            <span>本周回顾加载中…</span>
          )}
        </p>
        {triageCount > 0 || triage ? (
          <div className="flex shrink-0 items-center gap-3">
            <span className="whitespace-nowrap">
              <span className="text-lg font-semibold tabular-nums text-on-surface">{triageCount}</span>
              <span className="ml-1 text-xs text-hint">条待整理</span>
            </span>
            <Button
              variant={triage ? "primary" : "filled"}
              size="sm"
              onClick={() => {
                // 进入整理模式即清空多维筛选：否则列表被筛选裁窄，「N 条待整理」会大于可见条目，骗人。
                if (!triage) resetFilters();
                setTriage((v) => !v);
              }}
              title={triage ? "退出整理，恢复显示全部条目" : "只显示碎片区条目，逐条整理"}
            >
              {triage ? "退出整理" : "开始整理"}
            </Button>
          </div>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-success-container px-3 py-1 text-xs font-medium text-on-success-container">
            <Icon name="Check" size={13} strokeWidth={2.5} />
            已全部整理
          </span>
        )}
      </section>


      {/* 理完庆祝：一次性轻反馈（自动淡出），替代弹窗 */}
      {celebrate && (
        <div
          className="celebrate-in flex items-center gap-2 rounded-xl border border-success/30 bg-success-container px-4 py-2.5 text-sm font-medium text-on-success-container"
          aria-live="polite"
        >
          <Icon name="Check" size={15} strokeWidth={2.5} />
          <span>全部理完了 · 本周已替你归档 {archivedWeek} 条</span>
        </div>
      )}

      {/* 三维筛选：类型 × 分类 × 状态 */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-10 shrink-0 text-xs text-hint">类型</span>
          <Chip
            label="全部"
            active={filters.mediaType === "all"}
            onClick={() => setFilters({ mediaType: "all" })}
          />
          {MEDIA_TYPES.map((m) => (
            <Chip
              key={m}
              label={MEDIA_TYPE_LABEL[m]}
              active={filters.mediaType === m}
              onClick={() =>
                setFilters({ mediaType: filters.mediaType === m ? "all" : m })
              }
            />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-10 shrink-0 text-xs text-hint">分类</span>
          <Chip
            label="全部"
            active={filters.category === "all"}
            onClick={() => setFilters({ category: "all" })}
          />
          {CATEGORIES.map((c) => (
            <Chip
              key={c}
              label={c}
              active={filters.category === c}
              onClick={() =>
                setFilters({ category: filters.category === c ? "all" : c })
              }
            />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-10 shrink-0 text-xs text-hint">状态</span>
          <Chip
            label="全部"
            active={filters.status === "all"}
            onClick={() => setFilters({ status: "all" })}
          />
          {BUFFER_STATUSES.map((st) => (
            <Chip
              key={st}
              label={STATUS_LABEL[st]}
              active={filters.status === st}
              onClick={() =>
                setFilters({ status: filters.status === st ? "all" : st })
              }
            />
          ))}
        </div>
        {/* 第四维只在"真有待加工"或已开启时出现（常态不占位，与状态维同理）：一键把挂技能的条目捞到眼前。 */}
        {(pendingCount > 0 || filters.pendingOnly) && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-10 shrink-0 text-xs text-hint">待办</span>
            <Chip
              label={`只看待加工 ${pendingCount}`}
              active={filters.pendingOnly}
              onClick={() => setFilters({ pendingOnly: !filters.pendingOnly })}
            />
          </div>
        )}
        <div className="flex items-center gap-2 text-xs text-hint">
          <span>共 {buffer.length} 条</span>
          {buffer.length > 1 && !sel.mode && (
            <span className="text-on-surface-variant">J/K 移动 · Enter 打开 · Space 勾选 · Del 丢弃</span>
          )}
          {filters.tag && (
            <Chip
              label={`标签：${filters.tag} ×`}
              className="bg-primary/10 text-primary"
              onClick={() => setFilters({ tag: null })}
            />
          )}
          {filterActive && (
            <button
              className="text-xs text-hint underline-offset-2 hover:underline"
              onClick={resetFilters}
            >
              清除筛选
            </button>
          )}
          {buffer.length > 0 && (
            <div className="ml-auto flex items-center gap-2">
              {sel.mode && (
                <button
                  className="text-xs text-hint underline-offset-2 hover:underline"
                  onClick={() => sel.selectAll(buffer.map((f) => f.id))}
                  title="选中当前筛选结果的全部"
                >
                  全选 {buffer.length}
                </button>
              )}
              <button
                className={`text-xs underline-offset-2 hover:underline ${
                  sel.mode ? "font-medium text-primary" : "text-hint"
                }`}
                onClick={() => (sel.mode ? sel.exit() : sel.setMode(true))}
                title={sel.mode ? "退出多选" : "点选多条后批量放行/丢弃（Space 也可直接勾选）"}
              >
                {sel.mode ? "取消多选" : "多选"}
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 竖向日期时间线：切换整理模式时整段交叉淡入，避免列表"跳"一下 */}
      <section key={triage ? "triage" : "all"} className="caption-in flex flex-col gap-5 pb-6">
        {groups.length === 0 && (
          <p className="py-16 text-center text-sm text-hint">
            {loading
              ? "正在载入…"
              : triage
              ? "碎片区没有条目"
              : filters.pendingOnly
                ? "没有待加工的条目——采集时勾的技能都已点跑，或本次会话没勾过"
                : filters.status !== "all"
                  ? `碎片区没有「${STATUS_LABEL[filters.status]}」的条目`
                  : "碎片区没有条目"}
          </p>
        )}
        {groups.map((g) => (
          <div key={g.key} className="flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold text-on-surface-variant">
                {g.label}
              </span>
              <span className="h-px flex-1 bg-outline-variant" />
              <span className="text-xs text-on-surface-variant">{g.items.length}</span>
            </div>
            {g.items.map((f) => (
              <BufferRow
                key={f.id}
                f={f}
                dim={ageDim(f.createdAt)}
                fresh={f.id === justId}
                leaving={leaving.has(f.id)}
                selectable={sel.mode}
                selected={sel.has(f.id)}
                active={f.id === activeId}
                cursor={f.id === cursorId}
                onToggle={sel.toggle}
                onOpen={onOpen}
                withLeave={withLeave}
                archive={archive}
                trash={trash}
              />
            ))}
          </div>
        ))}
      </section>

      {sel.mode && sel.count > 0 && (
        <BatchBar
          count={sel.count}
          onClear={sel.clear}
          actions={[
            { key: "archive", label: "全部放行", onClick: () => runBatch("archived") },
            { key: "trash", label: "全部丢弃", danger: true, onClick: () => setBatchDiscard(true) },
          ]}
        />
      )}

      {/* 键盘 Del 的单条丢弃：鼠标点「丢弃」不弹确认（可恢复、动作定向），键盘误触成本高，多一道闸。 */}
      <ConfirmDialog
        open={delId !== null}
        title="丢弃这一条？"
        desc="移入回收站，30 天后才彻底清除；可在回收站恢复到碎片区。"
        confirmText="丢弃"
        onCancel={() => setDelId(null)}
        onConfirm={() => {
          const id = delId;
          setDelId(null);
          if (id) withLeave(id, trash);
        }}
      />

      <ConfirmDialog
        open={batchDiscard}
        title={`丢弃选中的 ${sel.count} 条？`}
        desc="移入垃圾站，30 天后才彻底清除；可随时在回收站恢复。"
        confirmText="全部丢弃"
        onCancel={() => setBatchDiscard(false)}
        onConfirm={() => {
          setBatchDiscard(false);
          runBatch("trash");
        }}
      />
      </div>

      <BackToTop scrollRef={scrollRef} />
    </div>
  );
}
