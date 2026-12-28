export async function requestScopedAccessToken(purpose: string, resource?: string | null): Promise<string> {
    const token = localStorage.getItem('token');
    if (!token) throw new Error('未授权，请先登录');

    const response = await fetch('/api/auth/scoped-token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ purpose, resource: resource || undefined }),
    });

    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(typeof payload.error === 'string' ? payload.error : '短期访问令牌生成失败');
    }

    const payload = await response.json();
    if (!payload?.token || typeof payload.token !== 'string') {
        throw new Error('短期访问令牌响应无效');
    }
    return payload.token;
}
