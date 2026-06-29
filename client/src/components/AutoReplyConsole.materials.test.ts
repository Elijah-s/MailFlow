import { describe, expect, it } from 'vitest';
import source from './AutoReplyConsole.tsx?raw';

describe('AutoReplyConsole material review boundary', () => {
    it('keeps material detail view-only and routes corrections through standalone submission', () => {
        expect(source).toContain('资料详情只用于查看和审核发布');
        expect(source).toContain('请到“提交资料变更”粘贴新的完整要求');
        expect(source).not.toContain('基于这条提交变更');
        expect(source).not.toContain('startMaterialChange');
        expect(source).not.toContain('onRequestChange');
    });

    it('shows internal references separately from sendable reply body', () => {
        expect(source).toContain('内部参考（仅供改写，不会作为发送正文）');
        expect(source).toContain('reviewReference');
        expect(source).not.toContain('task.draftReply?.zhReview');
    });

    it('keeps run history focused on Chinese labels instead of raw review text', () => {
        expect(source).toContain('run.reasonLabels');
        expect(source).toContain('run.generatedBody || run.error || formatDecision(run.decision)');
        expect(source).not.toContain('run.zhReview || run.generatedBody');
    });
});
