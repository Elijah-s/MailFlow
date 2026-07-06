export const STATUS_LABELS: Record<string, string> = {
    pending: '待质检',
    reviewing: '质检中',
    completed: '已完成',
    ignored: '已移出',
};

export const SOURCE_LABELS: Record<string, string> = {
    external_email_check: '争议命中',
    manual_batch: '手工入队',
    random_sample: '随机抽样',
    category_filter: '问题类型',
};

export const RESULT_LABELS: Record<string, string> = {
    passed: '通过',
    failed: '不通过',
};

export const HANDLER_GROUP_LABELS: Record<string, string> = {
    agent: '客服组',
    support: '支持组',
    all: '全部人员',
};

export const HANDLING_STATUS_LABELS: Record<string, string> = {
    replied_closed: '回复-完结',
    replied_followup: '回复-跟进',
    pending_verification: '等待核实',
    on_hold: '挂起',
    open: '待处理',
};

export const EMAIL_STATUS_LABELS: Record<string, string> = {
    pending: '待处理',
    assigned: '已分配',
    resolved: '已解决',
    sent: '已发送',
    open: '未处理',
    closed: '已关闭',
};
