import { lazy, Suspense } from 'react';
import { Input } from 'antd';

const RichTextEditor = lazy(() => import('./RichTextEditor.jsx'));

// 必须由独立组件透传 Form.Item 注入的 value / onChange；直接把 Suspense 放进 Form.Item 会吞掉受控属性。
export default function LazyRichTextEditor({ value, onChange, minHeight = 180, disabled = false, fallbackRows = 4 }) {
  return (
    <Suspense fallback={<Input.TextArea rows={fallbackRows} value={value || ''} disabled placeholder="编辑器加载中..." />}>
      <RichTextEditor value={value} onChange={onChange} minHeight={minHeight} disabled={disabled} />
    </Suspense>
  );
}
