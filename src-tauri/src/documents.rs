use crate::model::{CommandError, CoreResult};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, TextRef, Transact, Update,
};

pub const CONTENT_ROOT: &str = "content";

pub struct MaterializedDocument {
    pub content: String,
    pub state: Vec<u8>,
    pub state_vector: Vec<u8>,
    pub update: Vec<u8>,
}

fn document() -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

fn decode_update(bytes: &[u8]) -> CoreResult<Update> {
    Update::decode_v1(bytes).map_err(|error| {
        CommandError::new(
            "document-update-invalid",
            format!("文档增量更新无法解码：{error}"),
        )
    })
}

fn restore(state: Option<&[u8]>, baseline: &str) -> CoreResult<(Doc, TextRef)> {
    let document = document();
    let text = document.get_or_insert_text(CONTENT_ROOT);
    let mut transaction = document.transact_mut();
    if let Some(state) = state {
        transaction
            .apply_update(decode_update(state)?)
            .map_err(|error| {
                CommandError::new(
                    "document-state-invalid",
                    format!("文档 CRDT 状态无法应用：{error}"),
                )
            })?;
    } else if !baseline.is_empty() {
        text.insert(&mut transaction, 0, baseline);
    }
    drop(transaction);
    Ok((document, text))
}

fn materialize(document: &Doc, text: &TextRef, base: &StateVector) -> MaterializedDocument {
    let transaction = document.transact();
    MaterializedDocument {
        content: text.get_string(&transaction),
        state: transaction.encode_state_as_update_v1(&StateVector::default()),
        state_vector: transaction.state_vector().encode_v1(),
        update: transaction.encode_state_as_update_v1(base),
    }
}

pub fn apply_updates(
    state: Option<&[u8]>,
    baseline: &str,
    updates: &[Vec<u8>],
) -> CoreResult<MaterializedDocument> {
    let bootstrap = if state.is_none() && !updates.is_empty() {
        ""
    } else {
        baseline
    };
    let (document, text) = restore(state, bootstrap)?;
    let base = document.transact().state_vector();
    let mut transaction = document.transact_mut();
    for update in updates {
        transaction
            .apply_update(decode_update(update)?)
            .map_err(|error| {
                CommandError::new(
                    "document-update-invalid",
                    format!("文档增量更新无法应用：{error}"),
                )
            })?;
    }
    drop(transaction);
    Ok(materialize(&document, &text, &base))
}

fn common_prefix(left: &str, right: &str) -> usize {
    let mut offset = 0;
    for (a, b) in left.bytes().zip(right.bytes()) {
        if a != b {
            break;
        }
        offset += 1;
    }
    while !left.is_char_boundary(offset) || !right.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

fn common_suffix(left: &str, right: &str, prefix: usize) -> usize {
    let left = &left[prefix..];
    let right = &right[prefix..];
    let mut offset = 0;
    while offset < left.len() && offset < right.len() {
        let a = left.as_bytes()[left.len() - offset - 1];
        let b = right.as_bytes()[right.len() - offset - 1];
        if a != b {
            break;
        }
        offset += 1;
    }
    while !left.is_char_boundary(left.len() - offset)
        || !right.is_char_boundary(right.len() - offset)
    {
        offset -= 1;
    }
    offset
}

pub fn replace_content(
    state: Option<&[u8]>,
    baseline: &str,
    content: &str,
) -> CoreResult<MaterializedDocument> {
    let (document, text) = restore(state, baseline)?;
    let base = document.transact().state_vector();
    let mut transaction = document.transact_mut();
    let current = text.get_string(&transaction);
    if current != content {
        let prefix = common_prefix(&current, content);
        let suffix = common_suffix(&current, content, prefix);
        let old_end = current.len() - suffix;
        let new_end = content.len() - suffix;
        let index = current[..prefix].encode_utf16().count() as u32;
        let length = current[prefix..old_end].encode_utf16().count() as u32;
        if length > 0 {
            text.remove_range(&mut transaction, index, length);
        }
        if new_end > prefix {
            text.insert(&mut transaction, index, &content[prefix..new_end]);
        }
    }
    drop(transaction);
    Ok(materialize(&document, &text, &base))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_yjs_compatible_updates_and_empty_content() {
        let initial = replace_content(None, "", "中文😀正文").unwrap();
        let empty = replace_content(Some(&initial.state), &initial.content, "").unwrap();
        assert_eq!(empty.content, "");
        let restored = apply_updates(Some(&empty.state), "过期磁盘内容", &[]).unwrap();
        assert_eq!(restored.content, "");
    }

    #[test]
    fn full_state_baseline_does_not_duplicate_markdown_content() {
        let initial = replace_content(None, "", "初稿").unwrap();
        let restored = apply_updates(None, "初稿", &[initial.state]).unwrap();
        assert_eq!(restored.content, "初稿");
    }

    #[test]
    fn applies_replacement_diff_to_existing_document() {
        let initial = replace_content(None, "", "初稿").unwrap();
        let changed =
            replace_content(Some(&initial.state), &initial.content, "设备A的修改").unwrap();
        let restored =
            apply_updates(Some(&initial.state), &initial.content, &[changed.update]).unwrap();
        assert_eq!(restored.content, "设备A的修改");
    }

    #[test]
    fn merges_concurrent_updates_without_replacing_either_side() {
        let base = replace_content(None, "", "ab").unwrap();
        let left = replace_content(Some(&base.state), "ab", "a左b").unwrap();
        let right = replace_content(Some(&base.state), "ab", "a右b").unwrap();
        let left_update = apply_updates(Some(&base.state), "ab", &[])
            .map(|_| ())
            .unwrap();
        let _ = left_update;
        let base_vector = StateVector::decode_v1(&base.state_vector).unwrap();
        let left_doc = restore(Some(&left.state), "").unwrap();
        let right_doc = restore(Some(&right.state), "").unwrap();
        let left_diff = left_doc
            .0
            .transact()
            .encode_state_as_update_v1(&base_vector);
        let right_diff = right_doc
            .0
            .transact()
            .encode_state_as_update_v1(&base_vector);
        let merged = apply_updates(Some(&left.state), "", &[right_diff]).unwrap();
        let reverse = apply_updates(Some(&right.state), "", &[left_diff]).unwrap();
        assert_eq!(merged.content, reverse.content);
        assert!(merged.content.contains('左'));
        assert!(merged.content.contains('右'));
    }
}
