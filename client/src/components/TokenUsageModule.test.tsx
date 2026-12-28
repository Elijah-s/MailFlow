// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render, fireEvent, screen, waitFor, cleanup } from '@testing-library/react';
import TokenUsageModule from './TokenUsageModule';
vi.mock('recharts', () => ({ ResponsiveContainer: () => null, AreaChart: () => null,
    Area: () => null, CartesianGrid: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null }));
it('starts with all providers, preserves historical usage and encodes the selected provider',async () => {
    const fake = vi.fn<(url:string) => Promise<Response>>(async () => Response.json({providers:['one','two & more'],
        totals:{totalTokens:20,callCount:1,promptTokens:10,completionTokens:10},byModel:[],byFeature:[],dailyTrend:[],
        byStage:[{feature:'translation_body',providerId:'one',callCount:1,totalTokens:20,stage:null,usageSource:null}]}));
    vi.stubGlobal('fetch',fake);
    try {
        render(<TokenUsageModule/>);
        await screen.findAllByText('未细分');
        expect(fake.mock.calls[0][0]).not.toContain('providerId');
        fireEvent.change(screen.getByLabelText('服务商'),{target:{value:'two & more'}});
        await waitFor(()=>expect(fake.mock.calls.at(-1)?.[0]).toContain('providerId=two%20%26%20more'));
    } finally { cleanup(); vi.unstubAllGlobals(); }
});
