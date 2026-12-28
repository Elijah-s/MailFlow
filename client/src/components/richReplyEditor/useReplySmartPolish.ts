import { useState, type Dispatch, type SetStateAction } from 'react';
import type { Editor } from '@tiptap/react';
import { SmartPolishApiError } from '../../api/client';
import { parseSmartPolishStreamPreview } from '../../utils/polishText';
import { plainTextToHtml } from './textHelpers';

interface UseReplySmartPolishOptions {
    emailId: number;
    canUseAiAssist: boolean;
    editor: Editor | null;
    setError: Dispatch<SetStateAction<string | null>>;
}

export function useReplySmartPolish({
    emailId,
    canUseAiAssist,
    editor,
    setError,
}: UseReplySmartPolishOptions) {
    const [isPolishing, setIsPolishing] = useState(false);
    const [polishResult, setPolishResult] = useState<string | null>(null);
    const [polishedChinese, setPolishedChinese] = useState<string | null>(null);
    const [originalText, setOriginalText] = useState('');
    const [detectedLanguage, setDetectedLanguage] = useState('');
    const [targetLanguage, setTargetLanguage] = useState('');

    // Handle Smart AI Polish - 智能润色 (with streaming)
    const runSmartPolish = async (draftText: string) => {
        if (!canUseAiAssist) return;
        const text = String(draftText || '');
        if (!text.trim()) {
            setError('请先输入需要润色的内容');
            return;
        }

        try {
            setIsPolishing(true);
            setOriginalText(text);
            setError(null);
            setPolishResult(''); // Start with empty result
            setPolishedChinese(null);
            setDetectedLanguage('');
            setTargetLanguage('');

            const { api } = await import('../../api/client');

            let rawAccumulated = '';

            const pushStream = (incomingChunk: string) => {
                if (!incomingChunk) return;
                rawAccumulated += incomingChunk;
                const parsed = parseSmartPolishStreamPreview(rawAccumulated, { streaming: true });
                setPolishResult(parsed.reply);
                setPolishedChinese(parsed.zhReview ? parsed.zhReview : null);
            };

            const resetStream = () => {
                rawAccumulated = '';
                setPolishResult('');
                setPolishedChinese(null);
                setDetectedLanguage('');
                setTargetLanguage('');
            };

            const result = await api.smartPolishTextStream(
                text,
                emailId,
                pushStream,
                resetStream,
            );

            setPolishResult(result.polished);
            setDetectedLanguage(result.detectedLanguage || 'Unknown');
            setTargetLanguage(result.targetLanguage || 'English');
            if (result.polishedChinese !== undefined) {
                setPolishedChinese(
                    typeof result.polishedChinese === 'string' && result.polishedChinese.trim()
                        ? result.polishedChinese
                        : null,
                );
            } else {
                const fallbackZh = parseSmartPolishStreamPreview(rawAccumulated, { streaming: false }).zhReview;
                setPolishedChinese(fallbackZh || null);
            }
        } catch (err) {
            console.error('Smart polish failed:', err);
            setError(err instanceof SmartPolishApiError && err.code === 'CLIENT_REFRESH_REQUIRED'
                ? '页面版本已更新，请刷新后重试'
                : err instanceof Error ? err.message : '智能润色失败');
            setPolishResult(null);
        } finally {
            setIsPolishing(false);
        }
    };

    const handleSmartPolish = async () => {
        if (!editor) return;
        await runSmartPolish(editor.getText());
    };

    const applyPolish = () => {
        if (isPolishing || !editor || !polishResult?.trim()) return;
        editor.commands.setContent(plainTextToHtml(polishResult));
        setPolishResult(null);
        setPolishedChinese(null);
        setDetectedLanguage('');
        setTargetLanguage('');
    };

    const cancelPolish = () => {
        setPolishResult(null);
        setPolishedChinese(null);
        setDetectedLanguage('');
        setTargetLanguage('');
    };

    return {
        isPolishing,
        polishResult,
        polishedChinese,
        originalText,
        setOriginalText,
        detectedLanguage,
        targetLanguage,
        runSmartPolish,
        handleSmartPolish,
        applyPolish,
        cancelPolish,
    };
}
