import './EditorLoading.css';

export default function EditorLoading() {
    return (
        <div className="editor-loading-overlay" role="status" aria-live="polite">
            <div className="editor-loading-panel">
                <span className="editor-loading-text">编辑器加载中…</span>
            </div>
        </div>
    );
}
