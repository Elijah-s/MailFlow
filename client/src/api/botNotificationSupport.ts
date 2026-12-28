const BOT_NOTIFICATION_ERROR_MESSAGES: Record<string, string> = {
    BOT_NOTIFICATION_ENABLED_REQUIRED: '启用状态不能为空。',
    BOT_NOTIFICATION_INVALID_WEBHOOK: 'Webhook 地址格式不正确，请填写合法的 HTTPS Webhook 地址。',
    BOT_NOTIFICATION_CREDENTIAL_EMPTY: 'Webhook 地址不能为空。',
    BOT_NOTIFICATION_NOT_CONFIGURED: '请先保存有效的 Webhook 地址。',
    BOT_NOTIFICATION_PERMISSION_NOT_ACTIVATED: '机器人通知权限尚未完成激活，请完成发布阶段后再操作。',
    BOT_NOTIFICATION_SECRET_DECRYPT_FAILED: '已保存的签名密钥不可用，请重新保存配置。',
    BOT_NOTIFICATION_TEST_COOLDOWN: '测试发送过于频繁，请稍后再试。',
    BOT_NOTIFICATION_SENDER_BUSY: '当前有通知请求正在收口，请稍后再试。',
    BOT_NOTIFICATION_PROVIDER_REJECTED: '机器人平台拒绝了请求，请检查 Webhook 或签名密钥。',
    BOT_NOTIFICATION_PROVIDER_UNAVAILABLE: '机器人平台暂时不可用，请稍后再试。',
    BOT_NOTIFICATION_TEMPLATE_REQUIRED: '消息模板不能为空。',
    BOT_NOTIFICATION_TEMPLATE_TOO_LONG: '消息模板超过字符上限，请精简后重试。',
    BOT_NOTIFICATION_TEMPLATE_UNKNOWN_VARIABLE: '消息模板包含不支持的变量。',
    BOT_NOTIFICATION_TEMPLATE_MALFORMED: '消息模板中有未闭合或格式错误的变量。',
    BOT_NOTIFICATION_TEMPLATE_REQUIRED_VARIABLE: '消息模板缺少必填变量。',
    BOT_NOTIFICATION_RENDER_TOO_LONG: '模板渲染结果超过发送上限，请精简后重试。',
    BOT_NOTIFICATION_ANALYSIS_THRESHOLD_INVALID: '高峰分析阈值必须是 1 到 10000 的整数。',
    BOT_NOTIFICATION_ANALYSIS_MODEL_REQUIRED: '启用高峰分析前请选择有效的主模型。',
    BOT_NOTIFICATION_ANALYSIS_MODEL_INVALID: '高峰分析主模型已失效，请重新选择。',
    BOT_NOTIFICATION_ANALYSIS_FALLBACK_INVALID: '高峰分析备用模型无效或与主模型重复。',
    BOT_NOTIFICATION_ANALYSIS_SENDER_BUSY: '当前有高峰分析消息正在收口，请稍后再试。',
    BOT_NOTIFICATION_CONFIG_VERSION_REQUIRED: '配置版本缺失，请重新加载后再保存。',
    BOT_NOTIFICATION_CONFIG_VERSION_INVALID: '配置版本格式不正确，请重新加载后再保存。',
    BOT_NOTIFICATION_CONFIG_CONFLICT: '配置已被其他管理员更新，请重新加载后再保存。',
    BOT_NOTIFICATION_CONFIG_INVALID: '机器人通知配置格式不正确。',
    BOT_NOTIFICATION_CONFIG_MISSING: '机器人通知配置尚未初始化。',
    BOT_NOTIFICATION_TEMPLATE_KIND_INVALID: '消息模板类型不正确。',
    BOT_NOTIFICATION_TEST_MESSAGE_TYPE_INVALID: '测试消息类型不正确。',
    ROBOT_NOT_FOUND: '机器人不存在或已删除。',
    ROBOT_CONFIG_CONFLICT: '机器人配置已被其他管理员更新，请重新加载后再保存。',
    ROBOT_WEBHOOK_DUPLICATE: 'Webhook 已被其他机器人使用，请检查目标群。',
    ROBOT_BUSY: '机器人当前有在途发送或测试，请稍后重试。',
    ROBOT_DISABLED_BY_GLOBAL: '全局机器人通知已关闭，不能发送测试。',
    ROBOT_SCOPE_INVALID: '接收业务线范围无效，请重新选择。',
    ROBOT_IDEMPOTENCY_CONFLICT: '请求标识已用于不同机器人配置，请保留草稿后刷新。',
    BOT_NOTIFICATION_UPGRADE_REQUIRED: '机器人通知已升级，请刷新页面后使用新版配置。',
};

export class BotNotificationApiError extends Error {
    code?: string;
    status: number;

    constructor(message: string, status: number, code?: string) {
        super(message);
        this.name = 'BotNotificationApiError';
        this.status = status;
        this.code = code;
    }
}


export async function parseBotNotificationResponse<T>(response: Response, fallbackMessage: string): Promise<T> {
    let payload: unknown;
    try {
        payload = await response.json();
    } catch {
        throw new BotNotificationApiError(fallbackMessage, response.status);
    }
    if (!response.ok) {
        const code = payload && typeof payload === 'object' && 'code' in payload
            && typeof payload.code === 'string'
            ? payload.code
            : undefined;
        throw new BotNotificationApiError(
            code ? BOT_NOTIFICATION_ERROR_MESSAGES[code] || fallbackMessage : fallbackMessage,
            response.status,
            code,
        );
    }
    return payload as T;
}
