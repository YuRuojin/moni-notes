use crate::model::CoreResult;
use comrak::nodes::{NodeValue, Sourcepos};
use comrak::{parse_document, Arena, Options};

pub struct MarkdownLink {
    pub target: String,
    pub section: Option<String>,
    pub position: i64,
}

fn options() -> Options<'static> {
    let mut options = Options::default();
    options.extension.wikilinks_title_after_pipe = true;
    options
}

fn byte_offset(source: &str, line: usize, column: usize) -> CoreResult<usize> {
    let mut offset = 0;
    for (index, part) in source.split_inclusive('\n').enumerate() {
        if index + 1 == line {
            let column_offset = column.saturating_sub(1);
            if column_offset > part.len() || !part.is_char_boundary(column_offset) {
                return Err(format!("Markdown 节点列位置无效：{line}:{column}").into());
            }
            return Ok(offset + column_offset);
        }
        offset += part.len();
    }
    if line == source.lines().count() + 1 && column == 1 {
        return Ok(source.len());
    }
    Err(format!("Markdown 节点行位置无效：{line}:{column}").into())
}

fn range(source: &str, position: Sourcepos) -> CoreResult<(usize, usize)> {
    let start = byte_offset(source, position.start.line, position.start.column)?;
    let end = byte_offset(source, position.end.line, position.end.column)? + 1;
    if start > end || end > source.len() || !source.is_char_boundary(end) {
        return Err("Markdown 节点范围无效。".into());
    }
    Ok((start, end))
}

fn text_content(node: comrak::nodes::Node<'_>) -> String {
    let mut result = String::new();
    for child in node.descendants() {
        if let NodeValue::Text(text) = &child.data().value {
            result.push_str(text);
        }
    }
    result.trim_end_matches('#').trim().to_string()
}

pub fn links(source: &str) -> CoreResult<Vec<MarkdownLink>> {
    let arena = Arena::new();
    let root = parse_document(&arena, source, &options());
    let mut result = Vec::new();
    let mut section = None;
    for node in root.descendants() {
        let data = node.data();
        match &data.value {
            NodeValue::Heading(_) => section = Some(text_content(node)),
            NodeValue::WikiLink(link) => {
                let target = link.url.split('#').next().unwrap_or_default().trim();
                if target.is_empty() {
                    continue;
                }
                let (start, _) = range(source, data.sourcepos)?;
                result.push(MarkdownLink {
                    target: target.to_string(),
                    section: section.clone(),
                    position: start as i64,
                });
            }
            _ => {}
        }
    }
    Ok(result)
}

pub fn rename_wiki_links(
    source: &str,
    old_name: &str,
    new_name: &str,
) -> CoreResult<(String, usize)> {
    let arena = Arena::new();
    let root = parse_document(&arena, source, &options());
    let mut edits = Vec::new();
    for node in root.descendants() {
        let data = node.data();
        let NodeValue::WikiLink(link) = &data.value else {
            continue;
        };
        if link.url.split('#').next().unwrap_or_default().trim() != old_name {
            continue;
        }
        let (start, end) = range(source, data.sourcepos)?;
        let whole = &source[start..end];
        let relative = whole
            .find(&link.url)
            .ok_or("WikiLink 目标不在节点源码中。")?;
        edits.push((start + relative, old_name.len()));
    }
    edits.sort_by_key(|edit| std::cmp::Reverse(edit.0));
    let count = edits.len();
    let mut output = source.to_string();
    for (start, length) in edits {
        output.replace_range(start..start + length, new_name);
    }
    Ok((output, count))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_code_and_preserves_heading_and_alias() {
        let source = "# 阅读\n\n[[旧名#小节|显示名称]]\n\n```md\n[[旧名]]\n```\n`[[旧名]]`";
        let links = links(source).unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].section.as_deref(), Some("阅读"));
        let (renamed, count) = rename_wiki_links(source, "旧名", "新名").unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            renamed,
            "# 阅读\n\n[[新名#小节|显示名称]]\n\n```md\n[[旧名]]\n```\n`[[旧名]]`"
        );
        assert!(renamed.contains("```md\n[[旧名]]\n```"));
        assert!(renamed.contains("`[[旧名]]`"));
    }
}
