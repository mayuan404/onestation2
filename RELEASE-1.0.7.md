# onestation2 1.0.7

## 收口

统一「丢弃预览 DOM」的入口为 `dropPreviewDom()`（记滚动 → 清文档标记 → 清 DOM），
替换 `updatePreview` 里四处裸 `clear()`；`renderPreview` 恢复滚动时区分
「DOM 还在」与「DOM 被清过」两种情况。

## 实测覆盖

md ↔ md、md ↔ yaml、md ↔ 终端、md ↔ csv/json/html/txt/图片、md 视图切换、
md → 超大文件占位 → 回：滚动位置全部保持。
