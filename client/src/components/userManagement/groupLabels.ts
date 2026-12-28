const GROUP_KIND_LABELS: Record<string, string> = {
    customer_service: '客服组',
    support: '支持组',
    operations: '运营组',
};

export function groupKindLabel(kind?: string | null) {
    return kind ? GROUP_KIND_LABELS[kind] || kind : '未分组';
}
