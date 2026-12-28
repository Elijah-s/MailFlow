function escapeHtml(text: string) {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function plainTextToHtml(text: string) {
    return String(text || '')
        .split(/\n{2,}/)
        .map(block => block
            .split('\n')
            .map(line => escapeHtml(line))
            .join('<br>'))
        .filter(block => block.trim())
        .map(block => `<p>${block}</p>`)
        .join('');
}

export function toServerUploadPath(url: string) {
    const u = String(url || '');
    const m = u.match(/\/(?:api\/)?uploads\/([^?#]+)/);
    if (m?.[1]) return `uploads/${decodeURIComponent(m[1])}`;
    // Fallback: assume it's already a relative path expected by server
    return u.replace(/^\/+/, '');
}
