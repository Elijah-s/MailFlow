import { useEffect, useRef, useState } from 'react';
import { FileSpreadsheet, LoaderCircle } from 'lucide-react';
import { api } from '../api/client';
import { getNaturalDayCount } from '../utils/agentWorkloadExport';
import './AgentWorkloadExportButton.css';

const MAX_EXPORT_DAYS = 31;

interface AgentWorkloadExportButtonProps {
    accountId: number | null;
    startDate: string;
    endDate: string;
    canExport: boolean;
}

export default function AgentWorkloadExportButton({
    accountId,
    startDate,
    endDate,
    canExport,
}: AgentWorkloadExportButtonProps) {
    const [isExporting, setIsExporting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const inFlightRef = useRef(false);

    useEffect(() => {
        setError(null);
    }, [accountId, startDate, endDate]);

    if (!canExport) return null;

    const handleExport = async () => {
        if (inFlightRef.current) return;
        if (accountId === null) {
            setError('请先选择业务线');
            return;
        }

        const hasStart = Boolean(startDate);
        const hasEnd = Boolean(endDate);
        if (hasStart !== hasEnd) {
            setError('请完整选择开始和结束日期');
            return;
        }
        if (hasStart && hasEnd) {
            const naturalDays = getNaturalDayCount(startDate, endDate);
            if (naturalDays === null) {
                setError('日期范围无效，请重新选择');
                return;
            }
            if (naturalDays > MAX_EXPORT_DAYS) {
                setError(`单次最多导出 ${MAX_EXPORT_DAYS} 个自然日`);
                return;
            }
        }

        inFlightRef.current = true;
        setIsExporting(true);
        setError(null);
        try {
            const download = await api.exportAgentWorkload(hasStart && hasEnd
                ? { accountId, startDate, endDate }
                : { accountId, period: '30d' });
            const objectUrl = URL.createObjectURL(download.blob);
            try {
                const link = document.createElement('a');
                link.href = objectUrl;
                link.download = download.filename;
                document.body.appendChild(link);
                link.click();
                link.remove();
            } finally {
                URL.revokeObjectURL(objectUrl);
            }
        } catch (exportError) {
            setError(exportError instanceof Error ? exportError.message : '导出客服工作量失败');
        } finally {
            inFlightRef.current = false;
            setIsExporting(false);
        }
    };

    return (
        <div className="agent-workload-export">
            <button
                type="button"
                className="agent-workload-export-button"
                onClick={handleExport}
                disabled={isExporting || accountId === null}
                aria-label="导出客服组工作量Excel"
                title="导出客服组工作量Excel（仅统计当前有效客服组人员）"
            >
                {isExporting
                    ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
                    : <FileSpreadsheet size={15} aria-hidden="true" />}
                <span>{isExporting ? '导出中' : '导出客服组工作量'}</span>
            </button>
            {error && <span className="agent-workload-export-error" role="alert">{error}</span>}
        </div>
    );
}
