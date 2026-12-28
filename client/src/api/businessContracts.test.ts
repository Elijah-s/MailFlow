// @vitest-environment jsdom
import {afterEach,it,expect,vi} from 'vitest';
import pages from '../testFixtures/contracts/mail-pages.json';
import snapshot from '../testFixtures/contracts/personnel-members.json';
import job from '../testFixtures/contracts/translation-jobs.json';
import reply from '../testFixtures/contracts/reply-suggestions.json';
import {mailApi} from './mail';
import {usersApi} from './users';
import {replySuggestionsApi} from './replySuggestions';
import {pollBodyTranslation} from '../utils/translationJobPolling';
import {loadMemberships} from '../components/userManagement/members';
import type {PersonnelGroup} from './types/user';
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();localStorage.clear();});
it('accepts shared cursor pages and rejects an uncounted first page',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json(pages.first)).mockResolvedValueOnce(Response.json(pages.next)).mockResolvedValueOnce(Response.json(pages.next)));
    const previous=await mailApi.getEmailsPage();
    expect(await mailApi.getEmailsPage({cursor:'more'},{previous})).toMatchObject({count:2,unreadCount:1,nextCursor:null});
    await expect(mailApi.getEmailsPage()).rejects.toThrow('统计');
});
it('shared member revision is never converted to a number; conflicts reject',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(Response.json({error:'denied'},{status:403})));
    const current=await usersApi.getMemberSnapshot();
    expect(current?.authorizationVersion).toBe('9007199254740993');
    await expect(loadMemberships([{id:'17',version:4} as PersonnelGroup],current)).rejects.toThrow('版本');
    await expect(usersApi.getMemberSnapshot()).rejects.toThrow();
});
it('shared pending reply has no actionable draft',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json(reply)));
    const state=await replySuggestionsApi.generate(3);
    expect(state).toMatchObject({status:'pending',caseDetail:null,chineseAnswer:null,references:[]});
    expect(state).not.toHaveProperty('generationCheckpoint');
});
it('shared translation running state continues until a complete result',async()=>{
    vi.useFakeTimers();
    const read=vi.fn().mockResolvedValueOnce(Response.json({jobId:10})).mockResolvedValueOnce(Response.json(job))
        .mockResolvedValueOnce(Response.json({...job,status:'succeeded',translation:'成功'}));
    vi.stubGlobal('fetch',read);
    const task=pollBodyTranslation({emailId:3,token:null,sourceIdentity:'fixture',force:true,signal:new AbortController().signal,isStale:()=>false,timeoutMs:10000});
    await vi.advanceTimersByTimeAsync(1500);
    expect(await task).toMatchObject({translation:'成功'});
});
