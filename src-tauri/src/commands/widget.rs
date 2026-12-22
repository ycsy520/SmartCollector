use tauri::{AppHandle, Manager, Window};

use crate::error::AppError;

#[tauri::command]
pub async fn open_quick_capture(app: AppHandle, mode: String) -> Result<(), AppError> {
    let capture = match mode.as_str() {
        "capture" => true,
        "show" => false,
        _ => return Err(AppError::InputInvalid("未知快录模式".into())),
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::open_quick_capture(&app, capture)
    })
    .await
    .map_err(|e| AppError::Internal(format!("快录任务失败：{e}")))?
}

#[tauri::command]
pub async fn set_widget_panel_visible(app: AppHandle, visible: bool) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::set_panel_visible(&app, visible)
    })
    .await
    .map_err(|e| AppError::Internal(format!("快录面板任务失败：{e}")))?
}

#[tauri::command]
pub async fn set_widget_insight_visible(app: AppHandle, visible: bool) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::set_insight_visible(&app, visible)
    })
    .await
    .map_err(|e| AppError::Internal(format!("信息卡任务失败：{e}")))?
}

#[tauri::command]
pub async fn set_insight_pinned(app: AppHandle, pinned: bool) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let window = app
            .get_webview_window("widget-insight")
            .ok_or_else(|| AppError::InputInvalid("桌面信息卡未开启".into()))?;
        crate::services::widget::set_insight_pinned(&window, pinned)
    })
    .await
    .map_err(|e| AppError::Internal(format!("信息卡置顶任务失败：{e}")))?
}

#[tauri::command]
pub async fn restore_widget_quick_capture(app: AppHandle) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::restore_quick_capture(&app)
    })
    .await
    .map_err(|e| AppError::Internal(format!("恢复悬浮球任务失败：{e}")))?
}

#[tauri::command]
pub async fn show_widget_notice(
    app: AppHandle,
    level: String,
    message: String,
) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::show_notice(&app, &level, &message)
    })
    .await
    .map_err(|e| AppError::Internal(format!("提示任务失败：{e}")))?
}

#[tauri::command]
pub async fn send_widget_receipt(
    app: AppHandle,
    kind: String,
    fragment_id: Option<String>,
) -> Result<(), AppError> {
    let fragment_id = fragment_id.filter(|value| !value.is_empty());
    let receipt = match kind.as_str() {
        "collected" => crate::events::WidgetReceipt {
            kind: "collected",
            message: "已收进缓冲区".into(),
            fragment_id,
        },
        "duplicate" => crate::events::WidgetReceipt {
            kind: "duplicate",
            message: "这条内容已经收过了".into(),
            fragment_id,
        },
        _ => return Err(AppError::InputInvalid("未知收集反馈类型".into())),
    };
    if receipt
        .fragment_id
        .as_deref()
        .is_some_and(|value| value.chars().count() > 128)
    {
        return Err(AppError::InputInvalid("收集反馈片段编号无效".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::widget::send_receipt(&app, receipt);
    })
    .await
    .map_err(|e| AppError::Internal(format!("收集反馈任务失败：{e}")))
}

#[tauri::command]
pub fn widget_visibility(app: AppHandle) -> crate::events::WidgetVisibility {
    crate::services::widget::query_visibility(&app)
}

#[tauri::command]
pub fn show_widget_menu(window: Window) -> Result<(), AppError> {
    crate::services::widget::show_menu(&window)
}

#[tauri::command]
pub fn widget_ready(window: Window) -> Result<(), AppError> {
    if !crate::services::widget::is_widget_window(window.label()) {
        return Err(AppError::InputInvalid("不是桌面挂件窗口".into()));
    }
    crate::services::widget::panel_ready(&window);
    crate::services::widget::emit_ready(&window);
    Ok(())
}
