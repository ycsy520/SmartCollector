// 剪贴板接入。见 collect.rs：只在用户主动触发时收一次，无后台轮询。
pub mod collect;

use serde::Serialize;

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClipboardFailure {
    Occupied,
    Unsupported,
    Conversion,
    Unknown,
}

#[derive(Debug)]
pub enum ClipboardRead {
    Text(String),
    Unavailable,
    Failed(ClipboardFailure),
}

impl ClipboardRead {
    pub fn into_draft(self) -> (Option<String>, Option<ClipboardFailure>) {
        match self {
            Self::Text(text) => (Some(text), None),
            Self::Unavailable => (None, None),
            Self::Failed(error) => (None, Some(error)),
        }
    }

    pub fn into_collection(self) -> Result<Option<String>, AppError> {
        match self {
            Self::Text(text) => Ok(Some(text)),
            Self::Unavailable => Ok(None),
            Self::Failed(error) => {
                eprintln!("[smart-collector] 剪贴板读取失败：{error:?}");
                Err(AppError::ClipboardRead)
            }
        }
    }
}

fn classify(error: arboard::Error) -> ClipboardFailure {
    match error {
        arboard::Error::ClipboardOccupied => ClipboardFailure::Occupied,
        arboard::Error::ClipboardNotSupported => ClipboardFailure::Unsupported,
        arboard::Error::ConversionFailure => ClipboardFailure::Conversion,
        arboard::Error::ContentNotAvailable => ClipboardFailure::Unknown,
        arboard::Error::Unknown { .. } => ClipboardFailure::Unknown,
        _ => ClipboardFailure::Unknown,
    }
}

pub fn read_text() -> ClipboardRead {
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        Err(error) => return ClipboardRead::Failed(classify(error)),
    };
    match clipboard.get_text() {
        Ok(text) => ClipboardRead::Text(text),
        Err(arboard::Error::ContentNotAvailable) => ClipboardRead::Unavailable,
        Err(error) => ClipboardRead::Failed(classify(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_clipboard_failures_without_exposing_contents() {
        assert_eq!(
            classify(arboard::Error::ClipboardOccupied),
            ClipboardFailure::Occupied
        );
        assert_eq!(
            classify(arboard::Error::ClipboardNotSupported),
            ClipboardFailure::Unsupported
        );
        assert_eq!(
            classify(arboard::Error::ConversionFailure),
            ClipboardFailure::Conversion
        );
        assert_eq!(
            classify(arboard::Error::ContentNotAvailable),
            ClipboardFailure::Unknown
        );
    }

    #[test]
    fn draft_and_collection_keep_unavailable_separate_from_failure() {
        let (text, error) = ClipboardRead::Unavailable.into_draft();
        assert_eq!(text, None);
        assert_eq!(error, None);
        assert_eq!(ClipboardRead::Unavailable.into_collection().unwrap(), None);

        let (text, error) = ClipboardRead::Failed(ClipboardFailure::Occupied).into_draft();
        assert_eq!(text, None);
        assert_eq!(error, Some(ClipboardFailure::Occupied));
        assert!(matches!(
            ClipboardRead::Failed(ClipboardFailure::Occupied).into_collection(),
            Err(AppError::ClipboardRead)
        ));
    }
}
