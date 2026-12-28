import { api, type PersonnelGroup, type PersonnelGroupPosition } from '../../api/client';
import type { GroupMemberSnapshot } from '../../api/types/user';
export interface Membership {
    group: PersonnelGroup;
    position: PersonnelGroupPosition | null;
    allowEmailAssignment: boolean;
    authorizationVersion: string | null;
}
export async function loadMemberships(groups: PersonnelGroup[], snapshot: GroupMemberSnapshot | null) {
    const result=new Map<number,Membership>();
    const add=(group:PersonnelGroup, members:GroupMemberSnapshot['groups'][number]['members'], revision?:string)=>{
        for(const member of members) result.set(member.userId,{group,position:member.position,
            allowEmailAssignment:member.allowEmailAssignment === true,
            authorizationVersion:revision && /^\d+$/.test(revision) ? revision : null});
    };
    if (snapshot) {
        const rows=new Map(snapshot.groups.map(row=>[row.groupId,row]));
        if (rows.size!==groups.length || !/^\d+$/.test(snapshot.authorizationVersion)) throw new Error('人员组已变化，请刷新后重试');
        for(const group of groups) {
            const row=rows.get(group.id);
            if(!row || row.version!==group.version) throw new Error('人员组版本已变化，请刷新后重试');
            add(group,row.members,snapshot.authorizationVersion);
        }
    } else {
        for(let offset=0;offset<groups.length;offset+=3) await Promise.all(groups.slice(offset,offset+3).map(async group=>{
            const row=await api.getPersonnelGroupMembers(group.id);
            add(group,row.members,row.authorizationVersion);
        }));
    }
    return result;
}
