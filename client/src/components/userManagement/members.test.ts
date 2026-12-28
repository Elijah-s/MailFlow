import { it,expect,vi,afterEach } from 'vitest';
import { api, type PersonnelGroup } from '../../api/client';
import { loadMemberships } from './members';
afterEach(()=>vi.restoreAllMocks());
it('loads thirty groups in one member call and rejects mismatched versions',async()=>{
    const groups=Array.from({length:30},(_,i)=>({id:String(i),version:3} as PersonnelGroup));
    const batch={authorizationVersion:'9007199254740993',groups:groups.map(group=>({groupId:group.id,version:3,members:[]}))};
    const single=vi.spyOn(api,'getPersonnelGroupMembers');
    const all=vi.spyOn(api,'getMemberSnapshot').mockResolvedValue(batch);
    await loadMemberships(groups,await api.getMemberSnapshot());
    expect(all).toHaveBeenCalledOnce();expect(single).not.toHaveBeenCalled();
    batch.groups[0].version=4;
    await expect(loadMemberships(groups,batch)).rejects.toThrow('版本');
});
