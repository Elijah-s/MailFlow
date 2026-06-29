import type { ReplyFaqAvailableResponse } from '../api/client';

export function requireReplyFaqCategories(response: ReplyFaqAvailableResponse): string[] {
    if (!Array.isArray(response.categories)) {
        throw new Error('FAQ 类型数据异常，请刷新后重试');
    }

    return response.categories;
}
