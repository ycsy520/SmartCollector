use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use tauri::menu::{ContextMenu, Menu, MenuItem};
use tauri::{
    AppHandle, Emitter, LogicalPosition, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};

use crate::clip;
use crate::config::AppConfig;
use crate::dto::fragment::ClipboardOutcome;
use crate::error::AppError;
use crate::events::{
    ConfigChanged, FragmentCreated, WidgetDraft, WidgetNotice, WidgetReady, WidgetReceipt,
    WidgetVisibility, CONFIG_CHANGED, FRAGMENT_CREATED, WIDGET_DRAFT, WIDGET_NOTICE, WIDGET_READY,
    WIDGET_RECEIPT, WIDGET_VISIBILITY,
};
use crate::state::AppState;

#[derive(Default)]
struct PanelDrafts {
    ready: bool,
    pending: Option<WidgetDraft>,
    notice: Option<WidgetNotice>,
}

impl PanelDrafts {
    fn reset(&mut self) {
        self.ready = false;
        self.pending = None;
        self.notice = None;
    }

    fn mark_ready(&mut self) -> (Option<WidgetDraft>, Option<WidgetNotice>) {
        self.ready = true;
        (self.pending.take(), self.notice.take())
    }

    fn deliver(&mut self, draft: WidgetDraft) -> Option<WidgetDraft> {
        if self.ready {
            Some(draft)
        } else {
            self.pending = Some(draft);
            None
        }
    }

    // 原因条与草稿共用同一条订阅握手：面板未就绪先暂存，`widget_ready` 后补投。
    fn deliver_notice(&mut self, notice: WidgetNotice) -> Option<WidgetNotice> {
        if self.ready {
            Some(notice)
        } else {
            self.notice = Some(notice);
            None
        }
    }

    fn clear_pending(&mut self) {
        self.pending = None;
        self.notice = None;
    }
}

static PANEL_DRAFTS: Mutex<PanelDrafts> = Mutex::new(PanelDrafts {
    ready: false,
    pending: None,
    notice: None,
});
static WIDGET_OP_LOCK: Mutex<()> = Mutex::new(());
static MENU_HANDLER_INSTALLED: AtomicBool = AtomicBool::new(false);
static EXITING: AtomicBool = AtomicBool::new(false);
static INSIGHT_PINNED: AtomicBool = AtomicBool::new(false);
static QUICK_CAPTURE_SUSPENDED: AtomicBool = AtomicBool::new(false);

#[repr(usize)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Widget {
    Ball,
    Panel,
    Insight,
}

impl Widget {
    fn label(self) -> &'static str {
        match self {
            Self::Ball => "widget-ball",
            Self::Panel => "widget-panel",
            Self::Insight => "widget-insight",
        }
    }

    fn query(self) -> &'static str {
        match self {
            Self::Ball => "ball",
            Self::Panel => "panel",
            Self::Insight => "insight",
        }
    }

    fn size(self) -> (f64, f64) {
        match self {
            Self::Ball => (56.0, 56.0),
            Self::Panel => (400.0, 360.0),
            Self::Insight => (320.0, 220.0),
        }
    }

    fn min_size(self) -> (f64, f64) {
        match self {
            Self::Ball => self.size(),
            Self::Panel => (320.0, 260.0),
            Self::Insight => (260.0, 180.0),
        }
    }

    fn resizable(self) -> bool {
        !matches!(self, Self::Ball)
    }

    fn always_on_top(self) -> bool {
        self == Self::Ball || (self == Self::Insight && INSIGHT_PINNED.load(Ordering::SeqCst))
    }

    fn index(self) -> usize {
        self as usize
    }

    fn position(self, work_width: f64) -> LogicalPosition<f64> {
        let (width, _) = self.size();
        let x = match self {
            Self::Ball => work_width - width - 32.0,
            Self::Panel => work_width - width - 112.0,
            Self::Insight => 48.0,
        };
        LogicalPosition::new(x, 48.0)
    }
}

impl Widget {
    fn from_label(label: &str) -> Option<Self> {
        match label {
            "widget-ball" => Some(Self::Ball),
            "widget-panel" => Some(Self::Panel),
            "widget-insight" => Some(Self::Insight),
            _ => None,
        }
    }
}

#[cfg(all(target_os = "windows", target_env = "msvc"))]
mod native_subclass {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::Duration;

    use super::{apply_windows_widget_styles, Widget};

    type SubclassProc = unsafe extern "system" fn(isize, u32, usize, isize, usize, usize) -> isize;

    #[link(name = "comctl32")]
    extern "system" {
        fn SetWindowSubclass(
            hwnd: isize,
            proc: Option<SubclassProc>,
            id: usize,
            data: usize,
        ) -> i32;
        fn DefSubclassProc(hwnd: isize, message: u32, wparam: usize, lparam: isize) -> isize;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetWindowRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn GetClientRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn ClientToScreen(hwnd: isize, point: *mut Point) -> i32;
        fn GetDpiForWindow(hwnd: isize) -> u32;
        fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
        fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: isize,
            insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn IsWindow(hwnd: isize) -> i32;
        fn GetCursorPos(point: *mut Point) -> i32;
        fn GetAsyncKeyState(vk: i32) -> i16;
        fn SetCapture(hwnd: isize) -> isize;
        fn ReleaseCapture() -> i32;
        fn GetMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default, Debug)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Point {
        x: i32,
        y: i32,
    }

    // MSG（Win64，48 字节）：自管拖动循环要读线程消息队列。
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Msg {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: Point,
    }

    // MINMAXINFO 的前三个 POINT 与缩放无关，这里只取 ptMinTrackSize 的正确偏移。
    #[repr(C)]
    struct MinMaxInfo {
        reserved: Point,
        max_size: Point,
        max_position: Point,
        min_track_size: Point,
        max_track_size: Point,
    }

    #[repr(C)]
    struct MonitorInfo {
        size: u32,
        monitor: Rect,
        work: Rect,
        flags: u32,
    }

    #[repr(C)]
    struct WindowPos {
        hwnd: isize,
        after: isize,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        flags: u32,
    }

    #[repr(C)]
    struct NcCalcSizeParams {
        rgrc: [Rect; 3],
        lppos: *mut WindowPos,
    }

    const WM_SHOWWINDOW: u32 = 0x0018;
    const WM_ERASEBKGND: u32 = 0x0014;
    const WM_NCCALCSIZE: u32 = 0x0083;
    const WM_NCPAINT: u32 = 0x0085;
    const WM_NCACTIVATE: u32 = 0x0086;
    // Win10/11 未公开消息：DWM 在激活态变化时会请求系统绘制标题/边框。
    const WM_NCUAHDRAWCAPTION: u32 = 0x00ae;
    const WM_NCUAHDRAWFRAME: u32 = 0x00af;
    const WM_GETMINMAXINFO: u32 = 0x0024;
    const WM_DISPLAYCHANGE: u32 = 0x007e;
    const WM_ENTERSIZEMOVE: u32 = 0x0231;
    const WM_EXITSIZEMOVE: u32 = 0x0232;
    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const WM_NCLBUTTONDOWN: u32 = 0x00a1;
    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_RBUTTONDOWN: u32 = 0x0204;
    const WM_MBUTTONDOWN: u32 = 0x0207;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_CAPTURECHANGED: u32 = 0x0215;
    const HTCAPTION: usize = 2;
    const VK_ESCAPE: usize = 0x1b;
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_LAYERED: u32 = 0x0008_0000;

    static SNAP_GENERATIONS: [AtomicU64; 3] =
        [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)];
    pub(super) static SIZE_INITIALIZED: [AtomicBool; 3] = [
        AtomicBool::new(false),
        AtomicBool::new(false),
        AtomicBool::new(false),
    ];

    pub fn install(hwnd: isize, widget: Widget) {
        unsafe {
            SetWindowSubclass(hwnd, Some(subclass_proc), 1, widget.index());
        }
    }

    pub fn reset_size_initialized(widget: Widget) {
        SIZE_INITIALIZED[widget.index()].store(false, Ordering::SeqCst);
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        _id: usize,
        reference_data: usize,
    ) -> isize {
        let widget = match reference_data {
            0 => Some(Widget::Ball),
            1 => Some(Widget::Panel),
            2 => Some(Widget::Insight),
            _ => None,
        };
        let Some(widget) = widget else {
            return DefSubclassProc(hwnd, message, wparam, lparam);
        };

        match message {
            // 无边框窗口仍保留 WS_THICKFRAME 供缩放；把非客户区几何归零，透明边框不再透出桌面。
            WM_NCCALCSIZE if wparam != 0 => {
                let params = &mut *(lparam as *mut NcCalcSizeParams);
                let requested = params.rgrc[0];
                let result = DefSubclassProc(hwnd, message, wparam, lparam);
                params.rgrc[0] = requested;
                return result;
            }
            // 无装饰窗口下 tao 把 min_inner_size 当成外框尺寸，最小 client 会少掉一圈边框。
            // 先让 tao 写入它自己的值，再按实际边框差额覆盖，保证契约里的 client 下限。
            WM_GETMINMAXINFO => {
                let result = DefSubclassProc(hwnd, message, wparam, lparam);
                enforce_min_track_size(hwnd, widget, lparam);
                return result;
            }
            // 透明无边框窗没有任何非客户区内容可画。交给 DefWindowProc 时，Win11 会在
            // 激活态变化时把标题带（浅色底 + 窗口图标）画进窗口表面，失焦后也不清除。
            WM_NCACTIVATE => return 1,
            WM_NCPAINT | WM_NCUAHDRAWCAPTION | WM_NCUAHDRAWFRAME => return 0,
            // 背景由 WebView 逐像素合成，窗口自身不擦底，避免整窗矩形底色透出来。
            WM_ERASEBKGND => return 1,
            WM_SHOWWINDOW if wparam != 0 => apply_windows_widget_styles(hwnd, widget),
            // WS_EX_NOACTIVATE 下 DefWindowProc 的 SC_MOVE 会静默不做，球的拖动必须自管。
            WM_NCLBUTTONDOWN if widget == Widget::Ball && wparam == HTCAPTION => {
                drag_noactivate(hwnd, widget);
                return 0;
            }
            WM_ENTERSIZEMOVE => {
                generation(widget).fetch_add(1, Ordering::SeqCst);
            }
            WM_EXITSIZEMOVE => {
                refresh_layered_hit_region(hwnd);
                settle_window(hwnd, widget);
            }
            WM_DISPLAYCHANGE => {
                refresh_layered_hit_region(hwnd);
                settle_window(hwnd, widget);
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    // 自管拖动：NOACTIVATE 窗口拿不到系统 SC_MOVE 移动循环。捕获鼠标后跟随光标搬窗口，
    // 松开时走与 WM_EXITSIZEMOVE 相同的收尾（命中区重建 + 边缘吸附/回弹）。
    unsafe fn drag_noactivate(hwnd: isize, widget: Widget) {
        // 没按住左键就进循环会一直等 WM_LBUTTONUP，把主线程卡住（start_dragging 可被非点击路径调用）。
        const VK_LBUTTON: i32 = 0x01;
        if GetAsyncKeyState(VK_LBUTTON) >= 0 {
            return;
        }
        let mut origin_pt = Point::default();
        let mut rect = Rect::default();
        if GetCursorPos(&mut origin_pt) == 0 || GetWindowRect(hwnd, &mut rect) == 0 {
            return;
        }
        let offset_x = origin_pt.x - rect.left;
        let offset_y = origin_pt.y - rect.top;
        generation(widget).fetch_add(1, Ordering::SeqCst);
        SetCapture(hwnd);
        loop {
            let mut msg = Msg::default();
            let got = GetMessageW(&mut msg, 0, 0, 0);
            if got <= 0 {
                break;
            }
            match msg.message {
                WM_MOUSEMOVE => {
                    let mut pt = Point::default();
                    if GetCursorPos(&mut pt) != 0 {
                        SetWindowPos(
                            hwnd,
                            0,
                            pt.x - offset_x,
                            pt.y - offset_y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                }
                WM_LBUTTONUP | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_CAPTURECHANGED => break,
                WM_KEYDOWN if msg.w_param == VK_ESCAPE => break,
                _ => {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
        ReleaseCapture();
        refresh_layered_hit_region(hwnd);
        settle_window(hwnd, widget);
    }

    unsafe fn enforce_min_track_size(hwnd: isize, widget: Widget, lparam: isize) {
        unsafe {
            if lparam == 0 {
                return;
            }
            let mut window_rect = Rect::default();
            let mut client_rect = Rect::default();
            if GetWindowRect(hwnd, &mut window_rect) == 0
                || GetClientRect(hwnd, &mut client_rect) == 0
            {
                return;
            }
            let frame_width =
                window_rect.right - window_rect.left - (client_rect.right - client_rect.left);
            let frame_height =
                window_rect.bottom - window_rect.top - (client_rect.bottom - client_rect.top);
            let scale = dpi_scale(hwnd);
            let (min_width, min_height) = widget.min_size();
            let info = &mut *(lparam as *mut MinMaxInfo);
            info.min_track_size.x = info
                .min_track_size
                .x
                .max((min_width * scale) as i32 + frame_width);
            info.min_track_size.y = info
                .min_track_size
                .y
                .max((min_height * scale) as i32 + frame_height);
        }
    }

    // WS_EX_LAYERED 窗口改变尺寸后，系统记录的命中区域仍停在旧尺寸：
    // 缩放后右侧/底部出现点不到的死区，边缘也无法再次拖动。
    // 摘掉再挂回该样式会按当前尺寸重建表面；两步紧邻，不会插入绘制。
    pub(super) fn refresh_layered_hit_region(hwnd: isize) {
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if ex_style & WS_EX_LAYERED == 0 {
                return;
            }
            const FLAGS: u32 =
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex_style & !WS_EX_LAYERED) as isize);
            SetWindowPos(hwnd, 0, 0, 0, 0, 0, FLAGS);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style as isize);
            SetWindowPos(hwnd, 0, 0, 0, 0, 0, FLAGS);
        }
    }

    fn generation(widget: Widget) -> &'static AtomicU64 {
        &SNAP_GENERATIONS[widget.index()]
    }

    fn dpi_scale(hwnd: isize) -> f64 {
        unsafe { GetDpiForWindow(hwnd).max(96) as f64 / 96.0 }
    }

    fn settle_window(hwnd: isize, widget: Widget) {
        unsafe {
            let mut rect = Rect::default();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return;
            }
            let mut client = Rect::default();
            let mut client_origin = Point::default();
            if GetClientRect(hwnd, &mut client) == 0
                || ClientToScreen(hwnd, &mut client_origin) == 0
            {
                return;
            }
            let client_width = client.right - client.left;
            let client_height = client.bottom - client.top;
            // 可见面（client）相对窗口的位置：透明边框不参与吸附与越界判定。
            let frame_x = client_origin.x - rect.left;
            let frame_y = client_origin.y - rect.top;
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if monitor == 0 {
                return;
            }
            let mut info = MonitorInfo {
                size: std::mem::size_of::<MonitorInfo>() as u32,
                monitor: Rect::default(),
                work: Rect::default(),
                flags: 0,
            };
            if GetMonitorInfoW(monitor, &mut info) == 0 {
                return;
            }

            let scale = dpi_scale(hwnd);
            let margin = (12.0 * scale).round() as i32;
            let threshold = (24.0 * scale).round() as i32;
            let work = info.work;
            let mut x = client_origin.x;
            let mut y = client_origin.y;

            if widget == Widget::Ball {
                if (x - work.left).abs() <= threshold {
                    x = work.left + margin;
                } else if (work.right - (x + client_width)).abs() <= threshold {
                    x = work.right - client_width - margin;
                }
                if (y - work.top).abs() <= threshold {
                    y = work.top + margin;
                } else if (work.bottom - (y + client_height)).abs() <= threshold {
                    y = work.bottom - client_height - margin;
                }
            }

            // 球在边缘留出吸附内距；面板与卡片只做“拉回可见区”，允许贴边。
            let inset = if widget == Widget::Ball { margin } else { 0 };
            let max_x = work.right - client_width - inset;
            let max_y = work.bottom - client_height - inset;
            x = if max_x < work.left + inset {
                work.left
            } else {
                x.clamp(work.left + inset, max_x)
            };
            y = if max_y < work.top + inset {
                work.top
            } else {
                y.clamp(work.top + inset, max_y)
            };

            let window_x = x - frame_x;
            let window_y = y - frame_y;
            if window_x == rect.left && window_y == rect.top {
                return;
            }
            animate_to(hwnd, widget, rect.left, rect.top, window_x, window_y);
        }
    }

    fn animate_to(hwnd: isize, widget: Widget, from_x: i32, from_y: i32, to_x: i32, to_y: i32) {
        let token = generation(widget).fetch_add(1, Ordering::SeqCst) + 1;
        std::thread::spawn(move || {
            const STEPS: u64 = 9;
            for step in 1..=STEPS {
                std::thread::sleep(Duration::from_millis(16));
                if generation(widget).load(Ordering::SeqCst) != token {
                    return;
                }
                let t = step as f64 / STEPS as f64;
                let eased = 1.0 - (1.0 - t).powi(3);
                let x = from_x + ((to_x - from_x) as f64 * eased).round() as i32;
                let y = from_y + ((to_y - from_y) as f64 * eased).round() as i32;
                unsafe {
                    if IsWindow(hwnd) == 0 {
                        return;
                    }
                    SetWindowPos(
                        hwnd,
                        0,
                        x,
                        y,
                        0,
                        0,
                        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
            }
        });
    }
}

#[cfg(all(target_os = "windows", target_env = "msvc"))]
fn apply_windows_widget_styles(hwnd: isize, widget: Widget) {
    use std::sync::atomic::Ordering;

    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn GetClientRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn GetWindowRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn GetDpiForWindow(hwnd: isize) -> u32;
        fn SetWindowPos(
            hwnd: isize,
            insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn RedrawWindow(hwnd: isize, lprc: *const Rect, hrgn: isize, flags: u32) -> i32;
    }

    // 只在首次布局时把 client 校正到契约尺寸；隐藏再显示不重置用户缩放。
    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    const GWL_STYLE: i32 = -16;
    const GWL_EXSTYLE: i32 = -20;
    const WS_CAPTION: u32 = 0x00c0_0000;
    const WS_SYSMENU: u32 = 0x0008_0000;
    const WS_THICKFRAME: u32 = 0x0004_0000;
    const WS_MINIMIZEBOX: u32 = 0x0002_0000;
    const WS_MAXIMIZEBOX: u32 = 0x0001_0000;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_LAYERED: u32 = 0x0008_0000;
    const WS_EX_TOPMOST: u32 = 0x0000_0008;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    const WS_EX_APPWINDOW: u32 = 0x0004_0000;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const RDW_INVALIDATE: u32 = 0x0001;
    const RDW_ALLCHILDREN: u32 = 0x0080;
    const RDW_UPDATENOW: u32 = 0x0100;
    const RDW_FRAME: u32 = 0x0400;

    unsafe {
        // Tao rewrites cached styles during show(); reapply before the window becomes visible.
        // 面板与信息卡保留 WS_THICKFRAME：Tauri 的 undecorated resize 边条要靠它生效；
        // 球不可缩放，保留它会多出一圈无用的拖拽边条。
        // WS_SYSMENU 会让 Windows 11 的 DWM 在透明无边框窗口失焦时重绘标题和关闭按钮。
        let mut strip = WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
        if !widget.resizable() {
            strip |= WS_THICKFRAME;
        }
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        SetWindowLongPtrW(hwnd, GWL_STYLE, (style & !strip) as isize);
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        // 球不参与激活：可激活窗在未聚焦时，第一次点击会被系统拿去激活窗口、不进 WebView，
        // 用户看到的就是"点了球没反应，得再点一下"。NOACTIVATE 下点击直接进页面；
        // 面板由 open_quick_capture 主动 set_focus，不依赖球的激活态。
        let ex_style = if widget == Widget::Ball {
            ex_style | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE
        } else if widget.always_on_top() {
            (ex_style | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TOPMOST) & !WS_EX_APPWINDOW
        } else {
            (ex_style | WS_EX_TOOLWINDOW | WS_EX_LAYERED) & !WS_EX_TOPMOST
        };
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex_style & !WS_EX_APPWINDOW) as isize);
        let insert_after = if widget.always_on_top() { -1 } else { -2 };
        SetWindowPos(
            hwnd,
            insert_after,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
        RedrawWindow(
            hwnd,
            std::ptr::null(),
            0,
            RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW | RDW_FRAME,
        );

        let first_layout =
            !native_subclass::SIZE_INITIALIZED[widget.index()].swap(true, Ordering::SeqCst);
        let mut window_rect = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let mut client_rect = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if first_layout
            && GetWindowRect(hwnd, &mut window_rect) != 0
            && GetClientRect(hwnd, &mut client_rect) != 0
        {
            let scale = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
            let (width, height) = widget.size();
            let frame_width =
                window_rect.right - window_rect.left - (client_rect.right - client_rect.left);
            let frame_height =
                window_rect.bottom - window_rect.top - (client_rect.bottom - client_rect.top);
            let target_width = (width * scale) as i32 + frame_width;
            let target_height = (height * scale) as i32 + frame_height;
            SetWindowPos(
                hwnd,
                insert_after,
                0,
                0,
                target_width,
                target_height,
                SWP_NOMOVE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            if target_width != window_rect.right - window_rect.left
                || target_height != window_rect.bottom - window_rect.top
            {
                native_subclass::refresh_layered_hit_region(hwnd);
            }
        }
        SetWindowPos(
            hwnd,
            insert_after,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

#[cfg(all(target_os = "windows", not(target_env = "msvc")))]
fn apply_windows_widget_styles(_hwnd: isize, _widget: Widget) {}

pub fn is_widget_window(label: &str) -> bool {
    Widget::from_label(label).is_some()
}

#[cfg(all(target_os = "windows", target_env = "msvc"))]
pub fn ensure_native_styles(window: &tauri::Window) {
    if let Ok(native) = window.hwnd() {
        if let Some(widget) = Widget::from_label(window.label()) {
            apply_windows_widget_styles(native.0 as isize, widget);
        }
    }
}

#[cfg(not(all(target_os = "windows", target_env = "msvc")))]
pub fn ensure_native_styles(_window: &tauri::Window) {}

pub fn emit_ready(window: &tauri::Window) {
    let _ = window.emit(
        WIDGET_READY,
        WidgetReady {
            window: window.label().to_string(),
        },
    );
}

pub fn panel_ready(window: &tauri::Window) {
    if window.label() != Widget::Panel.label() {
        return;
    }
    let (draft, notice) = PANEL_DRAFTS.lock().unwrap().mark_ready();
    if let Some(draft) = draft {
        let _ = window.emit(WIDGET_DRAFT, draft);
    }
    if let Some(notice) = notice {
        let _ = window.emit(WIDGET_NOTICE, notice);
    }
}

fn deliver_draft(window: &WebviewWindow, draft: WidgetDraft) {
    let mut drafts = PANEL_DRAFTS.lock().unwrap();
    if let Some(draft) = drafts.deliver(draft) {
        let _ = window.emit(WIDGET_DRAFT, draft);
    }
}

fn deliver_notice(window: &WebviewWindow, notice: WidgetNotice) {
    let mut drafts = PANEL_DRAFTS.lock().unwrap();
    if let Some(notice) = drafts.deliver_notice(notice) {
        let _ = window.emit(WIDGET_NOTICE, notice);
    }
}

fn load_config(app: &AppHandle) -> AppConfig {
    let state = app.state::<AppState>();
    state
        .db
        .get()
        .ok()
        .and_then(|conn| crate::db::config_store::load(&conn).ok())
        .unwrap_or_default()
}

fn initial_position(app: &AppHandle, widget: Widget) -> LogicalPosition<f64> {
    let monitor = app.primary_monitor().ok().flatten();
    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let (origin_x, origin_y, work_width) = monitor
        .as_ref()
        .map(|m| {
            let work = m.work_area();
            (
                work.position.x,
                work.position.y,
                work.size.to_logical::<f64>(m.scale_factor()).width,
            )
        })
        .unwrap_or((0, 0, 1280.0));
    let position = widget.position(work_width);
    LogicalPosition::new(
        position.x + origin_x as f64 / scale,
        position.y + origin_y as f64 / scale,
    )
}

fn widget_url(app: &AppHandle, widget: Widget) -> WebviewUrl {
    #[cfg(debug_assertions)]
    {
        let mut url = app.config().build.dev_url.clone().unwrap_or_else(|| {
            "http://localhost:1420"
                .parse()
                .expect("Tauri dev URL fallback must be valid")
        });
        url.set_query(Some(&format!("widget={}", widget.query())));
        WebviewUrl::External(url)
    }
    #[cfg(not(debug_assertions))]
    {
        WebviewUrl::App(std::path::PathBuf::from(format!(
            "index.html?widget={}",
            widget.query()
        )))
    }
}

fn ensure_window(app: &AppHandle, widget: Widget) -> Result<(WebviewWindow, bool), AppError> {
    if let Some(window) = app.get_webview_window(widget.label()) {
        return Ok((window, false));
    }
    if widget == Widget::Panel {
        PANEL_DRAFTS.lock().unwrap().reset();
    }
    let (width, height) = widget.size();
    let (min_width, min_height) = widget.min_size();
    let position = initial_position(app, widget);
    let window = WebviewWindowBuilder::new(app, widget.label(), widget_url(app, widget))
        .title(match widget {
            Widget::Ball => "快录悬浮球",
            Widget::Panel => "快速记录",
            Widget::Insight => "桌面信息卡",
        })
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .position(position.x, position.y)
        .visible(false)
        .focused(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(widget.always_on_top())
        .skip_taskbar(true)
        .resizable(widget.resizable())
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .build()
        .map_err(|e| AppError::Internal(format!("创建挂件窗口失败：{e}")))?;
    #[cfg(all(target_os = "windows", target_env = "msvc"))]
    if let Ok(native) = window.hwnd() {
        let hwnd = native.0 as isize;
        window
            .run_on_main_thread(move || {
                native_subclass::install(hwnd, widget);
                apply_windows_widget_styles(hwnd, widget);
            })
            .map_err(|e| AppError::Internal(format!("安装挂件窗口样式失败：{e}")))?;
    }
    Ok((window, true))
}

fn request_destroy(app: &AppHandle, widget: Widget) {
    if let Some(window) = app.get_webview_window(widget.label()) {
        let _ = window.destroy();
    }
    #[cfg(all(target_os = "windows", target_env = "msvc"))]
    native_subclass::reset_size_initialized(widget);
}

fn destroy_window(app: &AppHandle, widget: Widget) -> Result<(), AppError> {
    let Some(window) = app.get_webview_window(widget.label()) else {
        #[cfg(all(target_os = "windows", target_env = "msvc"))]
        native_subclass::reset_size_initialized(widget);
        return Ok(());
    };
    let (tx, rx) = mpsc::channel();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = tx.send(());
        }
    });
    window
        .destroy()
        .map_err(|e| AppError::Internal(format!("销毁挂件窗口失败：{e}")))?;
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| AppError::Internal(format!("等待挂件窗口销毁超时：{}", widget.label())))?;
    #[cfg(all(target_os = "windows", target_env = "msvc"))]
    native_subclass::reset_size_initialized(widget);
    if widget == Widget::Insight {
        INSIGHT_PINNED.store(false, Ordering::SeqCst);
    }
    Ok(())
}

/// 启动时按已存配置创建挂件；默认全关，不再有 debug 探针环境变量入口。
pub fn start(app: &AppHandle) {
    if !MENU_HANDLER_INSTALLED.swap(true, Ordering::SeqCst) {
        app.on_menu_event(handle_widget_menu_event);
    }
    apply_config(app);
}

/// 设置保存或原生菜单改配置后热应用：球与快录面板同属一个开关，信息卡独立开关。
/// 必须离开 command/setup 调用栈：Wry 创建窗口会向主线程发消息并等待回执，
/// 在主线程 invoke 内直接 build 会与窗口管理器重入死锁。
pub fn apply_config(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || apply_config_now(&app));
}

fn apply_config_now(app: &AppHandle) {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    apply_config_locked(app);
}

fn apply_config_locked(app: &AppHandle) {
    if EXITING.load(Ordering::SeqCst) {
        return;
    }
    let cfg = load_config(app);
    if !cfg.widget_quick_capture_enabled {
        QUICK_CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
    }
    if cfg.widget_quick_capture_enabled && !QUICK_CAPTURE_SUSPENDED.load(Ordering::SeqCst) {
        if let Err(e) = ensure_window(app, Widget::Ball).and_then(|(window, _)| {
            window
                .show()
                .map_err(|e| AppError::Internal(format!("显示悬浮球失败：{e}")))
        }) {
            eprintln!("[smart-collector] {e}");
        }
        if let Err(e) = ensure_window(app, Widget::Panel) {
            eprintln!("[smart-collector] {e}");
        }
    } else {
        for widget in [Widget::Ball, Widget::Panel] {
            if let Err(e) = destroy_window(app, widget) {
                eprintln!("[smart-collector] {e}");
            }
        }
        PANEL_DRAFTS.lock().unwrap().clear_pending();
    }
    if cfg.widget_insight_enabled {
        if let Err(e) = ensure_window(app, Widget::Insight).and_then(|(window, _)| {
            window
                .show()
                .map_err(|e| AppError::Internal(format!("显示信息卡失败：{e}")))
        }) {
            eprintln!("[smart-collector] {e}");
        }
    } else if let Err(e) = destroy_window(app, Widget::Insight) {
        eprintln!("[smart-collector] {e}");
    }
    emit_visibility(app);
}

fn position_panel(app: &AppHandle, panel: &WebviewWindow) -> Result<(), AppError> {
    let Some(ball) = app.get_webview_window(Widget::Ball.label()) else {
        return Ok(());
    };
    let ball_pos = ball
        .outer_position()
        .map_err(|e| AppError::Internal(format!("读取悬浮球位置失败：{e}")))?;
    let ball_size = ball
        .outer_size()
        .map_err(|e| AppError::Internal(format!("读取悬浮球尺寸失败：{e}")))?;
    let panel_size = panel
        .outer_size()
        .map_err(|e| AppError::Internal(format!("读取快录面板尺寸失败：{e}")))?;
    let monitor = app
        .monitor_from_point(ball_pos.x as f64, ball_pos.y as f64)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let work = monitor.work_area();
    let gap = 12;
    let right = ball_pos.x + ball_size.width as i32 + gap;
    let left = ball_pos.x - panel_size.width as i32 - gap;
    let max_x =
        (work.position.x + work.size.width as i32 - panel_size.width as i32).max(work.position.x);
    let x = if right + panel_size.width as i32 <= work.position.x + work.size.width as i32 {
        right
    } else {
        left
    }
    .clamp(work.position.x, max_x);
    let max_y =
        (work.position.y + work.size.height as i32 - panel_size.height as i32).max(work.position.y);
    let y = (ball_pos.y - 24).clamp(work.position.y, max_y);
    panel
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| AppError::Internal(format!("摆放快录面板失败：{e}")))
}

pub fn reposition_panel_after_ball_move(app: &AppHandle) {
    let Some(panel) = app.get_webview_window(Widget::Panel.label()) else {
        return;
    };
    if !panel.is_visible().unwrap_or(false) {
        return;
    }
    if let Err(e) = position_panel(app, &panel) {
        eprintln!("[smart-collector] 悬浮球移动后面板避让失败：{e}");
    }
}

/// 面板/信息卡的实时可见性。窗口不存在或查询失败都按不可见算——对用户而言等价于"关着"。
pub fn query_visibility(app: &AppHandle) -> WidgetVisibility {
    let visible = |widget: Widget| {
        app.get_webview_window(widget.label())
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false)
    };
    WidgetVisibility {
        panel: visible(Widget::Panel),
        insight: visible(Widget::Insight),
        quick_capture_suspended: QUICK_CAPTURE_SUSPENDED.load(Ordering::SeqCst),
    }
}

/// 可见性任何变化都要广播：球点击、设置页按钮、Esc、提交成功收起、原生菜单关球。
/// 主窗口设置页据此把"已显示/已隐藏"与真实窗口对齐，不再靠本地猜测。
fn emit_visibility(app: &AppHandle) {
    let _ = app.emit(WIDGET_VISIBILITY, query_visibility(app));
}

/// 左键快录：capture=读一次剪贴板填草稿；show=只显示已有面板，绝不读取剪贴板。
pub fn open_quick_capture(app: &AppHandle, capture: bool) -> Result<(), AppError> {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    open_quick_capture_now(app, capture)
}

fn open_quick_capture_now(app: &AppHandle, capture: bool) -> Result<(), AppError> {
    if QUICK_CAPTURE_SUSPENDED.load(Ordering::SeqCst) {
        return Err(AppError::InputInvalid(
            "悬浮球已停用，可在设置中立即恢复".into(),
        ));
    }
    if !load_config(app).widget_quick_capture_enabled {
        return Err(AppError::InputInvalid("悬浮球已在设置中关闭".into()));
    }
    ensure_window(app, Widget::Ball)?;
    let (panel, _created) = ensure_window(app, Widget::Panel)?;
    position_panel(app, &panel)?;
    if capture {
        let (text, read_error) = clip::read_text().into_draft();
        let fragment_id = app.state::<AppState>().db.get().ok().and_then(|conn| {
            text.as_deref()
                .filter(|value| !value.trim().is_empty())
                .and_then(|value| crate::db::fragments::active_id_by_text(&conn, value).ok())
                .flatten()
        });
        deliver_draft(
            &panel,
            WidgetDraft {
                text,
                read_error,
                duplicate: fragment_id.is_some(),
                fragment_id,
            },
        );
    }
    panel
        .show()
        .map_err(|e| AppError::Internal(format!("显示快录面板失败：{e}")))?;
    panel
        .set_focus()
        .map_err(|e| AppError::Internal(format!("聚焦快录面板失败：{e}")))?;
    emit_visibility(app);
    Ok(())
}

pub fn set_panel_visible(app: &AppHandle, visible: bool) -> Result<(), AppError> {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    if !visible {
        if let Some(panel) = app.get_webview_window(Widget::Panel.label()) {
            panel
                .hide()
                .map_err(|e| AppError::Internal(format!("收起快录面板失败：{e}")))?;
        }
        PANEL_DRAFTS.lock().unwrap().clear_pending();
        emit_visibility(app);
        return Ok(());
    }
    open_quick_capture_now(app, false)
}

/// 信息卡显隐：关闭只 hide，不销毁 WebView（尺寸与会话保留）；重新显示走 ensure_window。
pub fn set_insight_visible(app: &AppHandle, visible: bool) -> Result<(), AppError> {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    if !visible {
        if let Some(insight) = app.get_webview_window(Widget::Insight.label()) {
            insight
                .hide()
                .map_err(|e| AppError::Internal(format!("隐藏信息卡失败：{e}")))?;
        }
        emit_visibility(app);
        return Ok(());
    }
    if !load_config(app).widget_insight_enabled {
        return Err(AppError::InputInvalid("桌面信息卡已在设置中关闭".into()));
    }
    let (insight, _created) = ensure_window(app, Widget::Insight)?;
    insight
        .show()
        .map_err(|e| AppError::Internal(format!("显示信息卡失败：{e}")))?;
    insight
        .set_focus()
        .map_err(|e| AppError::Internal(format!("聚焦信息卡失败：{e}")))?;
    emit_visibility(app);
    Ok(())
}

pub fn set_insight_pinned(window: &WebviewWindow, pinned: bool) -> Result<bool, AppError> {
    if window.label() != Widget::Insight.label() {
        return Err(AppError::InputInvalid("只有桌面信息卡可以切换置顶".into()));
    }
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    window
        .set_always_on_top(pinned)
        .map_err(|e| AppError::Internal(format!("切换信息卡置顶失败：{e}")))?;
    INSIGHT_PINNED.store(pinned, Ordering::SeqCst);
    #[cfg(all(target_os = "windows", target_env = "msvc"))]
    if let Ok(native) = window.hwnd() {
        apply_windows_widget_styles(native.0 as isize, Widget::Insight);
    }
    Ok(pinned)
}

/// 球体反馈的原因条：球上常驻失败/信息态时，点球不再读剪贴板，改由本命令打开快录面板
/// 并在顶部显示原因（面板未就绪先暂存，订阅确认后补投）。只展示，不读剪贴板、不落库。
pub fn show_notice(app: &AppHandle, level: &str, message: &str) -> Result<(), AppError> {
    let level = match level {
        "info" | "error" => level.to_string(),
        _ => return Err(AppError::InputInvalid("未知提示级别".into())),
    };
    let message = message.trim();
    if message.is_empty() {
        return Err(AppError::InputInvalid("提示内容为空".into()));
    }
    let message: String = message.chars().take(200).collect();
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    if QUICK_CAPTURE_SUSPENDED.load(Ordering::SeqCst) {
        return Err(AppError::InputInvalid(
            "悬浮球已停用，可在设置中立即恢复".into(),
        ));
    }
    if !load_config(app).widget_quick_capture_enabled {
        return Err(AppError::InputInvalid("悬浮球已在设置中关闭".into()));
    }
    let (panel, _created) = ensure_window(app, Widget::Panel)?;
    position_panel(app, &panel)?;
    deliver_notice(&panel, WidgetNotice { level, message });
    panel
        .show()
        .map_err(|e| AppError::Internal(format!("显示快录面板失败：{e}")))?;
    panel
        .set_focus()
        .map_err(|e| AppError::Internal(format!("聚焦快录面板失败：{e}")))?;
    emit_visibility(app);
    Ok(())
}

pub fn show_menu(window: &Window) -> Result<(), AppError> {
    let app = window.app_handle();
    let menu_error = |e| AppError::Internal(format!("打开悬浮球菜单失败：{e}"));
    let collect = MenuItem::with_id(app, "widget-collect", "收集粘贴板", true, None::<&str>)
        .map_err(menu_error)?;
    let show = MenuItem::with_id(app, "widget-show-main", "显示主窗口", true, None::<&str>)
        .map_err(menu_error)?;
    let suspend = MenuItem::with_id(
        app,
        "widget-suspend",
        "停用直到下次启动",
        true,
        None::<&str>,
    )
    .map_err(menu_error)?;
    let disable = MenuItem::with_id(app, "widget-disable", "停用悬浮球", true, None::<&str>)
        .map_err(menu_error)?;
    let menu = Menu::with_items(app, &[&collect, &show, &suspend, &disable]).map_err(menu_error)?;
    menu.popup(window.clone()).map_err(menu_error)
}

fn handle_widget_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id.as_ref() {
        "widget-collect" => collect_clipboard_with_receipt(app),
        "widget-show-main" => {
            crate::show_main(app);
            let _ = set_panel_visible(app, false);
        }
        "widget-suspend" => {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Err(error) = suspend_quick_capture(&app) {
                    eprintln!("[smart-collector] 临时停用悬浮球失败：{error}");
                    send_receipt(
                        &app,
                        WidgetReceipt {
                            kind: "failed",
                            message: "临时停用失败，请到设置中重试".into(),
                            fragment_id: None,
                        },
                    );
                }
            });
        }
        "widget-disable" => {
            let app = app.clone();
            std::thread::spawn(move || disable_quick_capture(&app));
        }
        _ => {}
    }
}

pub(crate) fn send_receipt(app: &AppHandle, receipt: WidgetReceipt) {
    if let Some(ball) = app.get_webview_window(Widget::Ball.label()) {
        let _ = ball.emit(WIDGET_RECEIPT, receipt);
    }
}

fn collect_clipboard_with_receipt(app: &AppHandle) {
    let result = (|| -> Result<ClipboardOutcome, AppError> {
        let state = app.state::<AppState>();
        let conn = state
            .db
            .get()
            .map_err(|e| AppError::DbRead(e.to_string()))?;
        let text = clip::read_text().into_collection()?;
        crate::commands::fragment::submit_clipboard_impl(&conn, text.as_deref())
    })();
    match result {
        Ok(ClipboardOutcome::Collected(outcome)) => {
            let _ = app.emit(
                FRAGMENT_CREATED,
                FragmentCreated {
                    fragment_id: outcome.fragment_id.clone(),
                    source: "clipboard",
                },
            );
            send_receipt(
                app,
                WidgetReceipt {
                    kind: "collected",
                    message: "已收进缓冲区".into(),
                    fragment_id: Some(outcome.fragment_id),
                },
            );
        }
        Ok(ClipboardOutcome::Skipped { reason, .. }) => {
            let (kind, message) = match reason.as_str() {
                "duplicate" => ("duplicate", "这条内容已经在缓冲区或归档中"),
                "empty" => ("empty", "剪贴板文本为空"),
                _ => ("no_text", "剪贴板里没有可收集的文本"),
            };
            send_receipt(
                app,
                WidgetReceipt {
                    kind,
                    message: message.into(),
                    fragment_id: None,
                },
            );
        }
        Err(error) => {
            eprintln!("[smart-collector] 悬浮球收集失败：{error}");
            send_receipt(
                app,
                WidgetReceipt {
                    kind: "failed",
                    message: "收集失败，请重试".into(),
                    fragment_id: None,
                },
            );
        }
    }
}

pub fn suspend_quick_capture(app: &AppHandle) -> Result<(), AppError> {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    QUICK_CAPTURE_SUSPENDED.store(true, Ordering::SeqCst);
    let mut first_error = None;
    for widget in [Widget::Ball, Widget::Panel] {
        if let Err(error) = destroy_window(app, widget) {
            eprintln!("[smart-collector] {error}");
            first_error.get_or_insert(error);
        }
    }
    PANEL_DRAFTS.lock().unwrap().clear_pending();
    emit_visibility(app);
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub fn restore_quick_capture(app: &AppHandle) -> Result<(), AppError> {
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    if !load_config(app).widget_quick_capture_enabled {
        return Err(AppError::InputInvalid("请先保存并开启快录悬浮球".into()));
    }
    QUICK_CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
    apply_config_locked(app);
    Ok(())
}

fn disable_quick_capture(app: &AppHandle) {
    let result = (|| -> Result<(), AppError> {
        let state = app.state::<AppState>();
        let conn = state
            .db
            .get()
            .map_err(|e| AppError::DbRead(e.to_string()))?;
        let mut cfg = crate::db::config_store::load(&conn)?;
        cfg.widget_quick_capture_enabled = false;
        crate::db::config_store::save(&conn, &cfg)
    })();
    if let Err(error) = result {
        eprintln!("[smart-collector] 停用悬浮球失败：{error}");
        send_receipt(
            app,
            WidgetReceipt {
                kind: "failed",
                message: "停用失败，请到设置中重试".into(),
                fragment_id: None,
            },
        );
        return;
    }
    let _ = app.emit(
        CONFIG_CHANGED,
        ConfigChanged {
            keys: vec!["widget_quick_capture_enabled".into()],
        },
    );
    apply_config(app);
}

pub fn destroy_all(app: &AppHandle) {
    EXITING.store(true, Ordering::SeqCst);
    let _guard = WIDGET_OP_LOCK.lock().unwrap();
    for widget in [Widget::Ball, Widget::Panel, Widget::Insight] {
        request_destroy(app, widget);
    }
    PANEL_DRAFTS.lock().unwrap().clear_pending();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widget_labels_are_explicitly_whitelisted() {
        for widget in [Widget::Ball, Widget::Panel, Widget::Insight] {
            assert!(is_widget_window(widget.label()));
            assert_eq!(Widget::from_label(widget.label()), Some(widget));
        }
        assert!(!is_widget_window("main"));
        assert!(!is_widget_window("widget-other"));
    }

    #[test]
    fn only_ball_is_always_on_top_until_insight_is_pinned() {
        let previous = INSIGHT_PINNED.swap(false, Ordering::SeqCst);
        assert!(Widget::Ball.always_on_top());
        assert!(!Widget::Panel.always_on_top());
        assert!(!Widget::Insight.always_on_top());
        INSIGHT_PINNED.store(true, Ordering::SeqCst);
        assert!(Widget::Insight.always_on_top());
        assert!(!Widget::Panel.always_on_top());
        INSIGHT_PINNED.store(previous, Ordering::SeqCst);
    }

    #[test]
    fn probe_sizes_match_contract() {
        assert_eq!(Widget::Ball.size(), (56.0, 56.0));
        assert_eq!(Widget::Panel.size(), (400.0, 360.0));
        assert_eq!(Widget::Insight.size(), (320.0, 220.0));
    }

    #[test]
    fn probe_positions_remain_inside_primary_work_area() {
        for widget in [Widget::Ball, Widget::Panel, Widget::Insight] {
            let LogicalPosition { x, y } = widget.position(1280.0);
            let (width, height) = widget.size();
            assert!(x >= 0.0);
            assert!(y >= 0.0);
            assert!(x + width <= 1280.0);
            assert!(y + height <= 1280.0);
        }
    }

    fn draft(text: &str) -> WidgetDraft {
        WidgetDraft {
            text: Some(text.into()),
            read_error: None,
            duplicate: false,
            fragment_id: None,
        }
    }

    fn notice(level: &str, message: &str) -> WidgetNotice {
        WidgetNotice {
            level: level.into(),
            message: message.into(),
        }
    }

    #[test]
    fn draft_arriving_before_subscription_is_replayed() {
        let mut drafts = PanelDrafts::default();
        assert!(drafts.deliver(draft("first")).is_none());
        let (replayed, _) = drafts.mark_ready();
        let replayed = replayed.expect("pending draft must be replayed");
        assert_eq!(replayed.text.as_deref(), Some("first"));
    }

    #[test]
    fn draft_arriving_after_subscription_is_delivered_immediately() {
        let mut drafts = PanelDrafts::default();
        let (pending, notice) = drafts.mark_ready();
        assert!(pending.is_none() && notice.is_none());
        let delivered = drafts
            .deliver(draft("first"))
            .expect("ready panel receives directly");
        assert_eq!(delivered.text.as_deref(), Some("first"));
    }

    #[test]
    fn recreating_panel_discards_old_pending_draft_and_readiness() {
        let mut drafts = PanelDrafts::default();
        assert!(drafts.deliver(draft("old")).is_none());
        drafts.reset();
        let (pending, notice) = drafts.mark_ready();
        assert!(pending.is_none() && notice.is_none());
        assert!(drafts.deliver(draft("new")).is_some());
    }

    #[test]
    fn hiding_panel_clears_pending_without_revoking_subscription() {
        let mut drafts = PanelDrafts::default();
        let (pending, _) = drafts.mark_ready();
        assert!(pending.is_none());
        drafts.clear_pending();
        assert!(drafts.deliver(draft("next")).is_some());
    }

    #[test]
    fn notice_arriving_before_subscription_is_replayed() {
        let mut drafts = PanelDrafts::default();
        assert!(drafts
            .deliver_notice(notice("error", "收集失败，请重试"))
            .is_none());
        let (_, replayed) = drafts.mark_ready();
        let replayed = replayed.expect("pending notice must be replayed");
        assert_eq!(replayed.level, "error");
        assert_eq!(replayed.message, "收集失败，请重试");
    }

    #[test]
    fn notice_after_subscription_is_delivered_immediately() {
        let mut drafts = PanelDrafts::default();
        drafts.mark_ready();
        let delivered = drafts
            .deliver_notice(notice("info", "这条内容已经在缓冲区或归档中"))
            .expect("ready panel receives directly");
        assert_eq!(delivered.level, "info");
    }

    #[test]
    fn hiding_panel_clears_pending_notice() {
        let mut drafts = PanelDrafts::default();
        assert!(drafts
            .deliver_notice(notice("error", "收集失败，请重试"))
            .is_none());
        drafts.clear_pending();
        assert!(drafts.mark_ready().1.is_none());
    }
}
