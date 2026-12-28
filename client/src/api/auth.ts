import { AUTHORIZATION_KEYSET_VERSION, AUTHORIZATION_KEYSET_VERSION_HEADER } from '../auth/authorizationCore';
import { API_BASE_URL } from './shared';

export const authApi = {
    async login(username: string, password: string): Promise<{
        token: string;
        user: {
            id: number;
            username: string;
            displayName: string;
            role: 'superadmin' | 'agent';
            department?: 'operations' | 'support' | 'agent';
        };
    }> {
        const response = await fetch(`${API_BASE_URL}/auth/login`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
            },
            body: JSON.stringify({ username, password })
        });
        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || '登录失败');
        }
        const data = await response.json();
        // 保存 token 到 localStorage
        localStorage.setItem('token', data.token);
        localStorage.setItem('user', JSON.stringify(data.user));
        return data;
    },
};
