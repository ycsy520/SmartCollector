//! Rust→前端事件 payload（02 §0）。命令层与 worker 共用此处定义，保证事件形状单源。

use serde::Serialize;

use crate::clip::ClipboardFailure;

pub const FRAGMENT_CREATED: &str = "fragment://created";
pub const FRAGMENT_STATUS: &str = "fragment://status";
pub const FRAGMENT_UPDATED: &str = "fragment://updated";
pub const CONFIG_CHANGED: &str = "config://changed";
/// 全局加速键唤起主窗口时，把**当前**剪贴板文本交给输入框当草稿。
/// 注意语义边界：只填草稿，不入库、不进模型上下文——是否收集仍由用户按「收进来」决定
/// （2026-09-26 剪贴板红线：收集必须由明示动作触发）。
pub const CLIPBOARD_DRAFT: &str = "clipboard://draft";
/// 片段已被**物理**删除（区别于 `delete_fragment` 的软删）。前端收到即从 store 移除该 id——
/// 不能再发 `fragment://updated`，那会让前端去 `get_fragment` 一条已不存在的记录、拿 NotFound 当报错弹给用户。
pub const FRAGMENT_PURGED: &str = "fragment://purged";
/// 挂件前端完成事件订阅后的握手；不表示业务数据已就绪。
pub const WIDGET_READY: &str = "widget://ready";
/// 左键快录：只把一次剪贴板读取结果送给快录面板当草稿。
pub const WIDGET_DRAFT: &str = "widget://draft";
/// 收集回执；球窗显示成功/重复/失败反馈，面板提交成功后也会把回执定向发给球窗。
pub const WIDGET_RECEIPT: &str = "widget://receipt";
/// 面板/信息卡可见性变化（球点击、设置页、Esc、提交成功都会改）。主窗口据此同步"已显示/已隐藏"。
pub const WIDGET_VISIBILITY: &str = "widget://visibility";
/// 球体反馈的原因提示；只发快录面板（点球查看失败/未收集原因时用）。
pub const WIDGET_NOTICE: &str = "widget://notice";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentCreated {
    pub fragment_id: String,
    pub source: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentStatus {
    pub fragment_id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentUpdated {
    pub fragment_id: String,
}

/// `fragment://purged` 载荷：无痕删除后需要前端丢弃的不止一条，但事件按条发（与 updated 一致口径）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentPurged {
    pub fragment_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigChanged {
    pub keys: Vec<String>,
}

/// `clipboard://draft` 载荷：无可用文本时 `text=None` 且 `readError=None`；
/// 真正的读取失败由 `readError` 分类，不再伪装成"没有文本"。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardDraft {
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_error: Option<ClipboardFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetReady {
    pub window: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetDraft {
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_error: Option<ClipboardFailure>,
    /// 本地活跃片段中是否已有同文；只读预检，不自动提交。
    pub duplicate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fragment_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetReceipt {
    pub kind: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fragment_id: Option<String>,
}

/// `widget://visibility` 载荷：窗口不存在按不可见算（与"被销毁"同义）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetVisibility {
    pub panel: bool,
    pub insight: bool,
    pub quick_capture_suspended: bool,
}

/// `widget://notice` 载荷：球体反馈的原因条（只发 panel）。`level` 取 `info`（重复/无文本）
/// 或 `error`（收集失败）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetNotice {
    pub level: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widget_draft_serializes_local_duplicate_result() {
        let draft = WidgetDraft {
            text: Some("same text".into()),
            read_error: None,
            duplicate: true,
            fragment_id: Some("fragment-id".into()),
        };
        assert_eq!(
            serde_json::to_value(draft).unwrap(),
            serde_json::json!({
                "text": "same text",
                "duplicate": true,
                "fragmentId": "fragment-id"
            })
        );
    }
}
