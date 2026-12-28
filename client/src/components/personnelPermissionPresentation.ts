import type { PermissionKey } from '../api/client';

interface PermissionPresentation {
    label: string;
    description: string;
}

export const PERMISSION_CATEGORY_LABELS: Record<string, string> = {
    personnel: '人员管理',
    email: '邮件处理',
    analytics: '数据与报表',
    quality: '质检中心',
    dispute: '争议查询',
    ai: 'AI 功能',
    knowledge: '知识助手',
    'mail-account': '邮箱管理',
    system: '系统设置',
    'external-api': '外部接口',
    'reply-faq': '回复知识库',
    notification: '通知设置',
};

const PERMISSION_PRESENTATION: Record<PermissionKey, PermissionPresentation> = {
    'personnel:view': { label: '查看人员', description: '查看人员列表、所属分组和岗位信息。' },
    'personnel:effective-access:view': { label: '查看人员有效权限', description: '查看某个人最终拥有的权限及其来源。' },
    'personnel:audit:view': { label: '查看权限变更记录', description: '查看人员、分组和权限的历史变更记录。' },
    'personnel:account:manage': { label: '管理人员账号', description: '新增、编辑、停用、合并账号和重置密码。' },
    'personnel:membership:manage': { label: '调整人员分组', description: '移动人员到其他分组，并调整客服组员或组长身份。' },
    'personnel:policy:manage': { label: '配置权限组', description: '新增权限组、设置默认组并调整分组权限。' },
    'email:view': { label: '查看邮件', description: '查看邮件、工单、备注、分类和受保护附件。' },
    'email:write': { label: '处理和回复邮件', description: '更新邮件流程、上传附件、回复或转发邮件。' },
    'email:compose': { label: '主动发送邮件', description: '通过系统邮箱新建并主动对外发送邮件。' },
    'email:assign': { label: '分配邮件', description: '将邮件或工单分配、改派给其他人员。' },
    'email:delete': { label: '删除邮件', description: '删除系统内已管理的邮件数据。' },
    'analytics:view': { label: '查看数据报表', description: '查看和导出运营统计、分析结果与报告。' },
    'analytics:manage': { label: '管理数据分析', description: '生成 AI 分析，并管理已保存的分析报告。' },
    'analytics:prompt:manage': { label: '配置分析提示词', description: '调整各邮箱账号的数据分析提示词。' },
    'reply-audit:view': { label: '查看回复审计', description: '查看邮件回复审计的汇总和明细。' },
    'quality-review:view': { label: '查看质检中心', description: '查看质检任务、案例、统计和导出数据。' },
    'quality-review:manage': { label: '执行质检任务', description: '领取、创建并保存质检工作结果。' },
    'token-usage:view': { label: '查看 AI 用量', description: '查看全局 AI Token 消耗和成本数据。' },
    'dispute:view': { label: '查看争议记录', description: '查看争议查询记录、状态和汇总数据。' },
    'dispute:query': { label: '发起争议查询', description: '手动调用外部服务查询争议信息。' },
    'ai:assist:use': { label: '使用 AI 助手', description: '使用翻译、润色、摘要和模型辅助功能。' },
    'ai:chat:use': { label: '使用 AI 对话', description: '使用 AI 对话和数据库查询工具。' },
    'ai:config:view': { label: '查看 AI 配置', description: '查看已脱敏的服务商配置和垃圾邮件运行记录。' },
    'ai:config:manage': { label: '管理 AI 配置', description: '管理服务商、模型、密钥、连接测试和运行任务。' },
    'knowledge:chat:use': { label: '使用知识助手', description: '读取获授权业务线的知识问答和来源。' },
    'knowledge:config:manage': { label: '管理知识配置', description: '管理业务线知识绑定和访问范围。' },
    'mail-account:manage': { label: '管理邮箱账号', description: '管理邮箱凭据和邮箱配置。' },
    'mail-sync:manage': { label: '管理邮件同步', description: '执行邮件同步并查看同步与实时连接状态。' },
    'ticket-category:manage': { label: '管理邮件分类', description: '新增或调整邮件、工单的分类信息。' },
    'announcement:manage': { label: '管理系统公告', description: '新增或修改系统内公告内容。' },
    'external-api:view': { label: '查看外部接口', description: '查看外部接口密钥信息和调用记录。' },
    'external-api:manage': { label: '管理外部接口', description: '创建、撤销接口密钥并清理调用记录。' },
    'reply-faq:use': { label: '使用回复知识库', description: '在回复邮件时读取已启用的常用问答内容。' },
    'reply-faq:manage': { label: '管理回复知识库', description: '编辑常用问答内容并管理发布版本。' },
    'notification:manage': { label: '管理机器人通知', description: '配置新邮件群机器人 Webhook、签名密钥和测试发送。' },
};

const AUDIT_ACTION_LABELS: Record<string, string> = {
    'personnel.group.create': '新增权限组',
    'personnel.group.update': '修改权限组',
    'personnel.group.delete': '删除权限组',
    'personnel.group.permissions.replace': '调整分组权限',
    'personnel.default_group.update': '更改默认客服组',
    'personnel.membership.move': '调整人员分组',
    'personnel.additional_support_access.grant': '授予兼支持组权限',
    'personnel.additional_support_access.revoke': '撤销兼支持组权限',
    'personnel.email_assignment.enable': '开启接收邮件指派',
    'personnel.email_assignment.disable': '关闭接收邮件指派',
    'personnel.account.create': '新增人员账号',
    'personnel.account.update': '修改人员账号',
    'personnel.account.disable': '停用人员账号',
    'personnel.account.merge': '合并人员账号',
    'personnel.permission.override': '调整个人权限',
};

export function permissionLabel(key: PermissionKey) {
    return PERMISSION_PRESENTATION[key].label;
}

export function permissionDescription(key: PermissionKey) {
    return PERMISSION_PRESENTATION[key].description;
}

export function auditActionLabel(action: string) {
    return AUDIT_ACTION_LABELS[action] || '其他权限变更';
}
