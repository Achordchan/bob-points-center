// 校验富文本是否包含实质内容：过滤 WangEditor 空状态标签（如 <p><br></p>、&nbsp;），同时保留纯图片等媒体内容。
export function hasRichTextContent(value) {
  const raw = String(value || '');
  if (/<img\b[^>]*>/i.test(raw)) return true;
  const text = raw
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\u200B/g, '')
    .trim();
  return text.length > 0;
}
