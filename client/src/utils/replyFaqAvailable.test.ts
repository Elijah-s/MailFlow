import { describe, expect, it } from 'vitest';

import { requireReplyFaqCategories } from './replyFaqAvailable';
import type { ReplyFaqAvailableResponse } from '../api/client';

const baseResponse: ReplyFaqAvailableResponse = {
    emailId: 1,
    account: {
        id: 1,
        email: 'support@example-c.test',
        externalCode: 'ACCOUNT_C',
    },
    items: [],
    categories: ['退款', '账号'],
};

describe('requireReplyFaqCategories', () => {
    it('uses service-provided categories as the only option source', () => {
        expect(requireReplyFaqCategories(baseResponse)).toEqual(['退款', '账号']);
    });

    it('throws when the API omits categories instead of deriving from filtered items', () => {
        const response = {
            ...baseResponse,
            categories: undefined,
        } as unknown as ReplyFaqAvailableResponse;

        expect(() => requireReplyFaqCategories(response)).toThrow('FAQ 类型数据异常');
    });
});
