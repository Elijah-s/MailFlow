// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import ReplyAttachmentList, { type ReplyAttachment } from './ReplyAttachmentList';

const attachments: ReplyAttachment[] = [
    {
        id: 'ready-mp4',
        filename: 'customer-recording.mp4',
        size: 4.1 * 1024 * 1024,
        mimetype: 'video/mp4',
        url: '/api/uploads/customer-recording.mp4',
        status: 'ready',
    },
    {
        id: 'uploading-audio',
        filename: 'voice.mp3',
        size: 640 * 1024,
        mimetype: 'audio/mpeg',
        status: 'uploading',
    },
    {
        id: 'failed-long-name',
        filename: 'a-very-long-attachment-name-that-must-not-resize-the-editor-layout.mp4',
        size: 2 * 1024 * 1024,
        mimetype: 'video/mp4',
        status: 'failed',
        error: '附件上传失败：服务器拒绝了不受支持的文件内容，详细信息需要在独立行内完整换行显示',
    },
];

afterEach(cleanup);

describe('ReplyAttachmentList', () => {
    it('renders stable attachment count, metadata and explicit states', () => {
        render(<ReplyAttachmentList attachments={attachments} onRemove={vi.fn()} />);

        expect(screen.getByRole('region', { name: '附件' })).toBeTruthy();
        expect(screen.getByText('3')).toBeTruthy();
        expect(screen.getByText('4.1 MB')).toBeTruthy();
        expect(screen.getByText('640 KB')).toBeTruthy();
        expect(screen.getByText('已上传')).toBeTruthy();
        expect(screen.getByText('上传中')).toBeTruthy();
        expect(screen.getByText('上传失败')).toBeTruthy();

        const longName = screen.getByText(attachments[2].filename);
        expect(longName.getAttribute('title')).toBe(attachments[2].filename);
        expect(screen.getByRole('alert').textContent).toContain('独立行内完整换行显示');
    });

    it('removes the selected attachment by stable id', () => {
        const onRemove = vi.fn();
        render(<ReplyAttachmentList attachments={attachments} onRemove={onRemove} />);

        fireEvent.click(screen.getByRole('button', { name: `移除附件 ${attachments[2].filename}` }));
        expect(onRemove).toHaveBeenCalledTimes(1);
        expect(onRemove).toHaveBeenCalledWith('failed-long-name');
    });
});
