import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertCircle, ArrowRight, ChevronDown, MessageCircle, RefreshCw, X } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { sanitizeBasicMarkdownHtml } from '../../utils/sanitizeHtml';

interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: Date;
    toolCalls?: Array<{
        name: string;
        arguments: Record<string, unknown>;
        result: unknown;
    }>;
}

interface AIProvider {
    id: string;
    name: string;
    models: string[];
    isActive: boolean;
}

type ToolCall = {
    name: string;
    arguments: Record<string, unknown>;
    result: unknown;
};

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

interface ChatMessageItemProps {
    msg: ChatMessage;
    showToolCalls: boolean;
    onToggleToolCalls: () => void;
}

const ChatMessageItem = memo(function ChatMessageItem({
    msg,
    showToolCalls,
    onToggleToolCalls,
}: ChatMessageItemProps) {
    const renderedSegments = useMemo(() => {
        if (msg.role !== 'assistant') return null;
        const { segments } = parseChartBlocks(msg.content);
        return segments.map(segment =>
            segment.type === 'text'
                ? { type: 'text' as const, html: formatMarkdown(segment.content) }
                : { type: 'chart' as const, chart: segment.chart },
        );
    }, [msg.content, msg.role]);

    return (
        <div className={`chat-message ${msg.role}`}>
            <div className="message-content">
                {msg.role === 'assistant' && renderedSegments ? (
                    <>
                        {renderedSegments.map((segment, idx) => (
                            segment.type === 'text' ? (
                                <div
                                    key={idx}
                                    className="markdown-content"
                                    dangerouslySetInnerHTML={{ __html: segment.html }}
                                />
                            ) : (
                                <ChatChart key={idx} chart={segment.chart} />
                            )
                        ))}
                    </>
                ) : (
                    <p>{msg.content}</p>
                )}
            </div>

            {/* 工具调用显示 */}
            {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="tool-calls-section">
                    <button
                        className="tool-calls-toggle"
                        onClick={onToggleToolCalls}
                    >
                        <Activity size={14} />
                        已调用 {msg.toolCalls.length} 个工具
                        <ChevronDown
                            size={14}
                            className={showToolCalls ? 'rotated' : ''}
                        />
                    </button>
                    {showToolCalls && (
                        <div className="tool-calls-list">
                            {msg.toolCalls.map((tc, idx) => (
                                <div key={idx} className="tool-call-item">
                                    <span className="tool-name">{tc.name}</span>
                                    <span className="tool-args">
                                        {JSON.stringify(tc.arguments)}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            <span className="message-time">
                {msg.timestamp.toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit'
                })}
            </span>
        </div>
    );
});

export function ChatModule({ storageScopeKey }: { storageScopeKey: string }) {
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [input, setInput] = useState('');
    const [providers, setProviders] = useState<AIProvider[]>([]);
    const [selectedProviderId, setSelectedProviderId] = useState<string>('');
    const [selectedModel, setSelectedModel] = useState<string>('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [showToolCalls, setShowToolCalls] = useState(false);

    const messagesEndRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const streamAbortRef = useRef<AbortController | null>(null);
    const rafIdRef = useRef<number | null>(null);
    const chatMessagesStorageKey = `chat_messages:${storageScopeKey}`;

    const persistMessages = useCallback((nextMessages: ChatMessage[]) => {
        try {
            if (nextMessages.length > 0) {
                localStorage.setItem(chatMessagesStorageKey, JSON.stringify(nextMessages.slice(-50)));
            }
        } catch (err) {
            console.error('Failed to persist chat messages:', err);
        }
    }, [chatMessagesStorageKey]);

    const handleToggleToolCalls = useCallback(() => {
        setShowToolCalls(prev => !prev);
    }, []);

    useEffect(() => {
        return () => {
            streamAbortRef.current?.abort();
            streamAbortRef.current = null;
            if (rafIdRef.current !== null) {
                window.cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
            }
        };
    }, []);

    // 加载 AI 配置
    useEffect(() => {
        const controller = new AbortController();

        const fetchConfig = async () => {
            try {
                const token = localStorage.getItem('token');
                const res = await fetch('/api/ai-config', {
                    headers: { 'Authorization': `Bearer ${token}` },
                    signal: controller.signal,
                });
                if (res.ok && !controller.signal.aborted) {
                    const config = await res.json();
                    if (controller.signal.aborted) return;
                    setProviders(config.providers || []);

                    // 从 localStorage 恢复用户选择的 provider/model
                    const savedProviderId = localStorage.getItem('chat_provider_id');
                    const savedModel = localStorage.getItem('chat_model');

                    // 验证保存的 provider 是否仍然存在
                    const savedProvider = config.providers?.find((p: AIProvider) => p.id === savedProviderId);

                    if (savedProvider) {
                        setSelectedProviderId(savedProviderId!);
                        // 验证保存的 model 是否仍在该 provider 中
                        if (savedModel && savedProvider.models?.includes(savedModel)) {
                            setSelectedModel(savedModel);
                        } else {
                            setSelectedModel(savedProvider.models?.[0] || '');
                        }
                    } else {
                        // 使用默认: 第一个活跃的 provider
                        const activeProvider = config.providers?.find((p: AIProvider) => p.isActive) || config.providers?.[0];
                        if (activeProvider) {
                            setSelectedProviderId(activeProvider.id);
                            setSelectedModel(activeProvider.models?.[0] || '');
                        }
                    }
                }
            } catch (e) {
                if (controller.signal.aborted || isAbortError(e)) return;
                console.error('Failed to load AI config:', e);
            }
        };
        void fetchConfig();

        // 从 localStorage 恢复会话
        const savedMessages = localStorage.getItem(chatMessagesStorageKey);
        if (savedMessages) {
            try {
                const parsed: unknown = JSON.parse(savedMessages);
                if (Array.isArray(parsed)) {
                    setMessages(parsed.map((m): ChatMessage => {
                        const obj = (m && typeof m === 'object') ? (m as Record<string, unknown>) : {};
                        return {
                            id: String(obj.id || ''),
                            role: obj.role === 'assistant' ? 'assistant' : 'user',
                            content: String(obj.content || ''),
                            timestamp: obj.timestamp ? new Date(String(obj.timestamp)) : new Date(),
                            toolCalls: Array.isArray(obj.toolCalls) ? (obj.toolCalls as ChatMessage['toolCalls']) : undefined,
                        };
                    }).filter(m => m.id));
                }
            } catch (e) {
                console.error('Failed to restore chat messages:', e);
            }
        }

        return () => {
            controller.abort();
        };
    }, [chatMessagesStorageKey]);

    // 滚动到底部
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages, loading]);

    // 当选择 provider 变化时，更新 model 并保存
    const handleProviderChange = (providerId: string) => {
        setSelectedProviderId(providerId);
        localStorage.setItem('chat_provider_id', providerId);
        const provider = providers.find(p => p.id === providerId);
        if (provider?.models?.length) {
            const newModel = provider.models[0];
            setSelectedModel(newModel);
            localStorage.setItem('chat_model', newModel);
        }
    };

    // 当选择 model 变化时保存
    const handleModelChange = (model: string) => {
        setSelectedModel(model);
        localStorage.setItem('chat_model', model);
    };

    // 发送消息
    const sendMessage = async () => {
        if (!input.trim() || loading) return;

        const userMessage: ChatMessage = {
            id: Date.now().toString(),
            role: 'user',
            content: input.trim(),
            timestamp: new Date()
        };

        const baseMessages = [...messages, userMessage];
        // 创建一个占位的 assistant 消息用于流式更新
        const assistantMessageId = (Date.now() + 1).toString();
        const assistantMessage: ChatMessage = {
            id: assistantMessageId,
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            toolCalls: []
        };

        setMessages([...baseMessages, assistantMessage]);
        setInput('');
        setLoading(true);
        setError(null);

        streamAbortRef.current?.abort();
        const controller = new AbortController();
        streamAbortRef.current = controller;

        let currentContent = '';
        let currentToolCalls: ToolCall[] = [];
        let pendingFlush = false;

        const applyAssistantSnapshot = () => {
            pendingFlush = false;
            rafIdRef.current = null;
            if (controller.signal.aborted) return;
            const snapshotContent = currentContent;
            const snapshotToolCalls = [...currentToolCalls];
            setMessages(prev => prev.map(m =>
                m.id === assistantMessageId
                    ? { ...m, content: snapshotContent, toolCalls: snapshotToolCalls }
                    : m
            ));
        };

        const scheduleAssistantFlush = () => {
            if (pendingFlush || controller.signal.aborted) return;
            pendingFlush = true;
            if (typeof window.requestAnimationFrame === 'function') {
                rafIdRef.current = window.requestAnimationFrame(applyAssistantSnapshot);
            } else {
                applyAssistantSnapshot();
            }
        };

        const flushImmediately = () => {
            if (rafIdRef.current !== null) {
                window.cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
            }
            if (pendingFlush) {
                applyAssistantSnapshot();
            }
        };

        try {
            const token = localStorage.getItem('token');
            const res = await fetch('/api/chat/stream', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    messages: baseMessages.map(m => ({
                        role: m.role,
                        content: m.content
                    })),
                    providerId: selectedProviderId,
                    model: selectedModel,
                    enableTools: true
                }),
                signal: controller.signal,
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.error || `请求失败: ${res.status}`);
            }

            // 处理 SSE 流式响应
            const reader = res.body?.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            if (reader) {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done || controller.signal.aborted) break;

                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';

                    for (const line of lines) {
                        if (line.startsWith('event: ')) {
                            // Skip event type line, we parse data directly
                            continue;
                        }
                        if (line.startsWith('data: ')) {
                            const data = line.slice(6);
                            let parsed: {
                                content?: string;
                                name?: string;
                                arguments?: Record<string, unknown>;
                                result?: unknown;
                                count?: number;
                                type?: string;
                                model?: string;
                                toolCalls?: ToolCall[];
                                error?: string;
                            };
                            try {
                                parsed = JSON.parse(data);
                            } catch {
                                continue;
                            }

                            // 处理不同事件类型
                            if (parsed.content) {
                                // 文本内容片段 (RAF-batched)
                                currentContent += parsed.content;
                                scheduleAssistantFlush();
                            } else if (parsed.name && parsed.result) {
                                // 工具调用结果
                                currentToolCalls.push({
                                    name: parsed.name,
                                    arguments: parsed.arguments || {},
                                    result: parsed.result
                                });
                                scheduleAssistantFlush();
                            } else if (parsed.count !== undefined) {
                                // 工具调用开始 - 仅对提示词模拟模式，从显示内容中移除工具调用 JSON 块
                                const toolCallPattern = /```json\s*\n?\s*\{"tool_call"[\s\S]*?\}\s*\n?\s*```/g;
                                if (toolCallPattern.test(currentContent)) {
                                    currentContent = currentContent.replace(toolCallPattern, '').trim();
                                    scheduleAssistantFlush();
                                }
                            } else if (parsed.type === 'clear_content') {
                                // clear_content 事件 - 工具调用后重置内容累积器
                                console.log('[Chat] Received clear_content, resetting currentContent');
                                currentContent = '';
                            } else if (parsed.model) {
                                // 完成事件
                                if (parsed.toolCalls) {
                                    currentToolCalls = parsed.toolCalls;
                                    scheduleAssistantFlush();
                                }
                            } else if (parsed.error) {
                                throw new Error(parsed.error);
                            }
                        }
                    }
                }
            }

            flushImmediately();
            if (!controller.signal.aborted) {
                const finalAssistant: ChatMessage = {
                    ...assistantMessage,
                    content: currentContent,
                    toolCalls: [...currentToolCalls],
                };
                const finalMessages = [...baseMessages, finalAssistant];
                setMessages(finalMessages);
                persistMessages(finalMessages);
            }
        } catch (e: unknown) {
            flushImmediately();
            if (controller.signal.aborted || isAbortError(e)) return;

            setError(e instanceof Error ? e.message : '发送消息失败');
            console.error('Chat error:', e);
            // 如果出错，移除空占位消息并保存当前消息历史
            const nextMessages = currentContent
                ? [...baseMessages, { ...assistantMessage, content: currentContent, toolCalls: [...currentToolCalls] }]
                : baseMessages;
            setMessages(nextMessages);
            persistMessages(nextMessages);
        } finally {
            if (streamAbortRef.current === controller) {
                streamAbortRef.current = null;
            }
            if (!controller.signal.aborted) {
                setLoading(false);
            }
        }
    };

    // 处理键盘事件
    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void sendMessage();
        }
    };

    // 清空会话
    const clearChat = () => {
        streamAbortRef.current?.abort();
        streamAbortRef.current = null;
        setMessages([]);
        localStorage.removeItem(chatMessagesStorageKey);
        localStorage.removeItem('chat_messages');
    };

    // 获取当前 provider 的模型列表
    const currentProvider = providers.find(p => p.id === selectedProviderId);
    const availableModels = currentProvider?.models || [];

    return (
        <div className="chat-container fade-in">
            {/* Header */}
            <div className="chat-header">
                <div className="chat-header-left">
                    <h2>
                        <MessageCircle size={24} />
                        AI 助手
                    </h2>
                    <p className="chat-subtitle">智能数据查询与分析</p>
                </div>
                <div className="chat-header-right">
                    {/* Provider 选择 */}
                    <select
                        className="chat-select"
                        value={selectedProviderId}
                        onChange={(e) => handleProviderChange(e.target.value)}
                    >
                        {providers.map(p => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                    </select>

                    {/* Model 选择 */}
                    <select
                        className="chat-select"
                        value={selectedModel}
                        onChange={(e) => handleModelChange(e.target.value)}
                    >
                        {availableModels.map(m => (
                            <option key={m} value={m}>{m}</option>
                        ))}
                    </select>

                    {/* 清空按钮 */}
                    <button
                        className="chat-clear-btn"
                        onClick={clearChat}
                        title="清空对话"
                    >
                        <X size={16} />
                    </button>
                </div>
            </div>

            {/* Messages */}
            <div className="chat-messages">
                {messages.length === 0 ? (
                    <div className="chat-welcome">
                        <MessageCircle size={48} strokeWidth={1} />
                        <h3>你好！我是 AI 助手</h3>
                        <p>我可以帮你查询工单统计、客服数据、邮件信息等。试着问我：</p>
                        <div className="chat-suggestions">
                            <button onClick={() => setInput('今天有多少新工单？')}>
                                今天有多少新工单？
                            </button>
                            <button onClick={() => setInput('各客服的工作量统计')}>
                                各客服的工作量统计
                            </button>
                            <button onClick={() => setInput('问题类型分布情况')}>
                                问题类型分布情况
                            </button>
                            <button onClick={() => setInput('最近30天的邮件趋势')}>
                                最近30天的邮件趋势
                            </button>
                        </div>
                    </div>
                ) : (
                    messages.map(msg => (
                        <ChatMessageItem
                            key={msg.id}
                            msg={msg}
                            showToolCalls={showToolCalls}
                            onToggleToolCalls={handleToggleToolCalls}
                        />
                    ))
                )}

                {/* Loading indicator */}
                {loading && (
                    <div className="chat-message assistant loading">
                        <div className="typing-indicator">
                            <span></span>
                            <span></span>
                            <span></span>
                        </div>
                    </div>
                )}

                {/* Error message */}
                {error && (
                    <div className="chat-error">
                        <AlertCircle size={16} />
                        {error}
                    </div>
                )}

                <div ref={messagesEndRef} />
            </div>

            {/* Input Area */}
            <div className="chat-input-area">
                <div className="chat-input-wrapper">
                    <textarea
                        ref={inputRef}
                        className="chat-input"
                        placeholder="输入消息... (Shift+Enter 换行)"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyDown={handleKeyDown}
                        disabled={loading}
                        rows={1}
                    />
                    <button
                        className="chat-send-btn"
                        onClick={() => void sendMessage()}
                        disabled={loading || !input.trim()}
                    >
                        {loading ? (
                            <RefreshCw size={18} className="spinning" />
                        ) : (
                            <ArrowRight size={18} />
                        )}
                    </button>
                </div>
            </div>
        </div>
    );
}

// 图表颜色配置
const CHART_COLORS = ['#C9A962', '#8884d8', '#82ca9d', '#ffc658', '#ff7c43', '#a4de6c', '#d0ed57'];

// 图表数据接口
interface ChartData {
    type: 'bar' | 'line' | 'pie';
    title?: string;
    data: Array<{ name: string; value: number;[key: string]: unknown }>;
}

// 内容段落类型
type ContentSegment =
    | { type: 'text'; content: string }
    | { type: 'chart'; chart: ChartData };

// 解析消息中的图表块，返回有序的内容段落
function parseChartBlocks(content: string): { text: string; charts: ChartData[]; segments: ContentSegment[] } {
    const charts: ChartData[] = [];
    const segments: ContentSegment[] = [];
    const chartPattern = /:::chart\s*\n?([\s\S]*?)\n?:::/g;

    let lastIndex = 0;
    let match;

    while ((match = chartPattern.exec(content)) !== null) {
        // 添加图表前的文本段落
        const textBefore = content.slice(lastIndex, match.index).trim();
        if (textBefore) {
            segments.push({ type: 'text', content: textBefore });
        }

        // 解析图表数据
        try {
            const chartData = JSON.parse(match[1].trim());
            if (chartData.type && chartData.data) {
                charts.push(chartData as ChartData);
                segments.push({ type: 'chart', chart: chartData as ChartData });
            }
        } catch (e) {
            console.warn('Failed to parse chart data:', e);
        }

        lastIndex = match.index + match[0].length;
    }

    // 添加最后一段文本
    const textAfter = content.slice(lastIndex).trim();
    if (textAfter) {
        segments.push({ type: 'text', content: textAfter });
    }

    // 移除图表块后的纯文本（向后兼容）
    const text = content.replace(chartPattern, '').trim();

    return { text, charts, segments };
}

// Chat 图表组件
function ChatChart({ chart }: { chart: ChartData }) {
    const { type, title, data } = chart;

    return (
        <div className="chat-chart">
            {title && <div className="chat-chart-title">{title}</div>}
            <ResponsiveContainer width="100%" height={200}>
                {type === 'bar' ? (
                    <BarChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
                        <XAxis dataKey="name" tick={{ fill: '#999', fontSize: 12 }} />
                        <YAxis tick={{ fill: '#999', fontSize: 12 }} />
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                            labelStyle={{ color: '#fff' }}
                        />
                        <Bar dataKey="value" fill="#C9A962" radius={[4, 4, 0, 0]}>
                            {data.map((_, index) => (
                                <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                            ))}
                        </Bar>
                    </BarChart>
                ) : type === 'line' ? (
                    <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
                        <XAxis dataKey="name" tick={{ fill: '#999', fontSize: 12 }} />
                        <YAxis tick={{ fill: '#999', fontSize: 12 }} />
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                            labelStyle={{ color: '#fff' }}
                        />
                        <Line type="monotone" dataKey="value" stroke="#C9A962" strokeWidth={2} dot={{ fill: '#C9A962' }} />
                    </LineChart>
                ) : type === 'pie' ? (
                    <PieChart>
                        <Pie
                            data={data}
                            dataKey="value"
                            nameKey="name"
                            cx="50%"
                            cy="50%"
                            outerRadius={70}
                            label={({ name, percent }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
                            labelLine={{ stroke: '#666' }}
                        >
                            {data.map((_, index) => (
                                <Cell key={`cell-${index}`} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                            ))}
                        </Pie>
                        <Tooltip
                            contentStyle={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8 }}
                        />
                        <Legend />
                    </PieChart>
                ) : null}
            </ResponsiveContainer>
        </div>
    );
}

// 简单的 Markdown 格式化（带 XSS 防护）
function formatMarkdown(text: string): string {
    if (!text) return '';

    let html = text
        // 代码块
        .replace(/```(\w*)\n?([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
        // 行内代码
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        // 粗体
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        // 斜体
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        // 标题
        .replace(/^### (.+)$/gm, '<h4>$1</h4>')
        .replace(/^## (.+)$/gm, '<h3>$1</h3>')
        .replace(/^# (.+)$/gm, '<h2>$1</h2>')
        // 列表
        .replace(/^- (.+)$/gm, '<li>$1</li>')
        .replace(/^(\d+)\. (.+)$/gm, '<li>$2</li>')
        // 换行
        .replace(/\n/g, '<br />');

    // 包裹列表项
    html = html.replace(/(<li>.*<\/li>)+/g, '<ul>$&</ul>');

    return sanitizeBasicMarkdownHtml(html);
}
