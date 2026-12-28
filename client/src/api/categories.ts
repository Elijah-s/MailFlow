import { getCachedCategories } from './categoriesCache';
import type { EmailCategory } from './types/mail';

export const categoriesApi = {
    async getCategories(): Promise<EmailCategory[]> {
        return getCachedCategories();
    },
};
