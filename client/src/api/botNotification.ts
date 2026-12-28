import { parseBotNotificationResponse } from './botNotificationSupport';
import { API_BASE_URL, buildQuery, getAuthHeaders } from './shared';
import type { ApiRequestOptions } from './types/common';
import type {
    BotNotificationAiProvider,
    BotNotificationBusinessLine,
    BotNotificationConfigPayload,
    BotNotificationConfigResponse,
    BotNotificationDeleteResponse,
    BotNotificationDelivery,
    BotNotificationDeliveryListParams,
    BotNotificationListResponse,
    BotNotificationPreviewResponse,
    BotNotificationRobot,
    BotNotificationRobotListParams,
    BotNotificationRobotMutationPayload,
    BotNotificationRobotTestPayload,
    BotNotificationRobotUpdatePayload,
    BotNotificationSettings,
    BotNotificationSettingsUpdatePayload,
    BotNotificationTemplateKind,
    BotNotificationTestRecord,
} from './types/botNotification';

export const botNotificationApi = {
    async getBotNotificationConfig(): Promise<BotNotificationConfigResponse> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/config`, {
            headers: getAuthHeaders()
        });
        return parseBotNotificationResponse<BotNotificationConfigResponse>(response, '获取机器人通知配置失败');
    },

    async updateBotNotificationConfig(payload: BotNotificationConfigPayload): Promise<BotNotificationConfigResponse> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/config`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
        });
        return parseBotNotificationResponse<BotNotificationConfigResponse>(response, '保存机器人通知配置失败');
    },

    async getBotNotificationSettings(options: ApiRequestOptions = {}): Promise<BotNotificationSettings> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/settings`, {
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationSettings>(response, '获取机器人通知全局设置失败');
    },

    async updateBotNotificationSettings(
        payload: BotNotificationSettingsUpdatePayload,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationSettings> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/settings`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationSettings>(response, '保存机器人通知全局设置失败');
    },

    async getBotNotificationRobots(
        params: BotNotificationRobotListParams = {},
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationListResponse<BotNotificationRobot>> {
        const query = buildQuery({
            q: params.q,
            status: params.status && params.status !== 'all' ? params.status : undefined,
            businessLineId: params.businessLineId,
            cursor: params.cursor,
            limit: params.limit,
        });
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots${query}`, {
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationListResponse<BotNotificationRobot>>(response, '获取机器人列表失败');
    },

    async createBotNotificationRobot(
        payload: BotNotificationRobotMutationPayload,
        idempotencyKey: string,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationRobot> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots`, {
            method: 'POST',
            headers: {
                ...getAuthHeaders(),
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(payload),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationRobot>(response, '创建机器人失败');
    },

    async getBotNotificationRobot(id: string, options: ApiRequestOptions = {}): Promise<BotNotificationRobot> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots/${encodeURIComponent(id)}`, {
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationRobot>(response, '获取机器人详情失败');
    },

    async updateBotNotificationRobot(
        id: string,
        payload: BotNotificationRobotUpdatePayload,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationRobot> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots/${encodeURIComponent(id)}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationRobot>(response, '保存机器人配置失败');
    },

    async deleteBotNotificationRobot(
        id: string,
        expectedConfigVersion: string,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationDeleteResponse> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: getAuthHeaders(),
            body: JSON.stringify({ expectedConfigVersion }),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationDeleteResponse>(response, '删除机器人失败');
    },

    async testBotNotificationRobot(
        id: string,
        payload: BotNotificationRobotTestPayload,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationTestRecord> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/robots/${encodeURIComponent(id)}/test`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify(payload),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationTestRecord>(response, '发送测试消息失败');
    },

    async getBotNotificationRobotTest(
        id: string,
        requestId: string,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationTestRecord> {
        const response = await fetch(
            `${API_BASE_URL}/bot-notification/robots/${encodeURIComponent(id)}/tests/${encodeURIComponent(requestId)}`,
            {
                headers: getAuthHeaders(),
                ...(options.signal ? { signal: options.signal } : {}),
            },
        );
        return parseBotNotificationResponse<BotNotificationTestRecord>(response, '获取测试结果失败');
    },

    async previewBotNotification(
        kind: BotNotificationTemplateKind,
        template: string,
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationPreviewResponse> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/preview`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ kind, template }),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationPreviewResponse>(response, '生成消息预览失败');
    },

    async testBotNotification(messageType: BotNotificationTemplateKind = 'base'): Promise<BotNotificationConfigResponse> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/test`, {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ messageType }),
        });
        return parseBotNotificationResponse<BotNotificationConfigResponse>(response, '发送测试消息失败');
    },

    async getBotNotificationAiModels(): Promise<BotNotificationAiProvider[]> {
        const response = await fetch(`${API_BASE_URL}/ai/models`, {
            headers: getAuthHeaders(),
        });
        return parseBotNotificationResponse<BotNotificationAiProvider[]>(response, '获取可用 AI 模型失败');
    },

    async getBotNotificationBusinessLines(options: ApiRequestOptions = {}): Promise<BotNotificationBusinessLine[]> {
        const response = await fetch(`${API_BASE_URL}/bot-notification/business-lines`, {
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationBusinessLine[]>(response, '获取业务线列表失败');
    },

    async getBotNotificationDeliveries(
        params: BotNotificationDeliveryListParams = {},
        options: ApiRequestOptions = {},
    ): Promise<BotNotificationListResponse<BotNotificationDelivery>> {
        const query = buildQuery({
            robotId: params.robotId,
            accountId: params.accountId,
            type: params.type && params.type !== 'all' ? params.type : undefined,
            status: params.status && params.status !== 'all' ? params.status : undefined,
            from: params.from,
            to: params.to,
            cursor: params.cursor,
            limit: params.limit,
        });
        const response = await fetch(`${API_BASE_URL}/bot-notification/deliveries${query}`, {
            headers: getAuthHeaders(),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseBotNotificationResponse<BotNotificationListResponse<BotNotificationDelivery>>(response, '获取投递记录失败');
    },
};
