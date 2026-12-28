import { Search, Plus, Shield } from 'lucide-react';
import type {UserInfo} from '../../api/client';
import type {Membership} from './members';
export function PeopleList({peopleSearch,setPeopleSearch,canManageAccount,openCreateUser,filterChips,peopleGroupFilter,
    setPeopleGroupFilter,filteredUsers,users,userMembership,selectedPersonId,selectPerson,positionLabel,getDepartmentFallbackLabel}:{
    peopleSearch:string;setPeopleSearch:(value:string)=>void;canManageAccount:boolean;openCreateUser:()=>void;
    filterChips:Array<{id:string;label:string;count:number}>;peopleGroupFilter:string;setPeopleGroupFilter:(value:string)=>void;
    filteredUsers:UserInfo[];users:UserInfo[];userMembership:(user:UserInfo)=>Membership|null;selectedPersonId:number|null;
    selectPerson:(user:UserInfo)=>void;positionLabel:(value:string)=>string;getDepartmentFallbackLabel:(user:UserInfo)=>string;
}) {
    return (
        <aside className="people-master" aria-label="人员列表">
            <div className="people-master-toolbar">
                <label className="people-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                        value={peopleSearch}
                        onChange={event => setPeopleSearch(event.target.value)}
                        placeholder="姓名、账号、工号或分组"
                        aria-label="搜索人员"
                    />
                </label>
                {canManageAccount && (
                    <button className="btn-primary compact" onClick={openCreateUser}>
                        <Plus size={14} />
                        添加用户
                    </button>
                )}
            </div>
            <div className="people-chips" role="group" aria-label="人员筛选">
                {filterChips.map(chip => (
                    <button
                        key={chip.id}
                        type="button"
                        className={`people-chip ${peopleGroupFilter === chip.id ? 'active' : ''}`}
                        aria-pressed={peopleGroupFilter === chip.id}
                        onClick={() => setPeopleGroupFilter(chip.id)}
                    >
                        {chip.label}
                        <span>{chip.count}</span>
                    </button>
                ))}
            </div>
            <div className="people-count">{filteredUsers.length} / {users.length} 人</div>
            <ul className="people-list">
                {filteredUsers.map(user => {
                    const membership = userMembership(user);
                    const subtitle = user.role === 'superadmin'
                        ? '管理员'
                        : `${membership ? membership.group.name : getDepartmentFallbackLabel(user)}${membership?.position ? ` · ${positionLabel(membership.position)}` : ''}`;
                    return (
                        <li key={user.id}>
                            <button
                                type="button"
                                className={`person-row ${selectedPersonId === user.id ? 'active' : ''} ${user.isActive === false ? 'inactive' : ''}`}
                                aria-current={selectedPersonId === user.id}
                                onClick={() => selectPerson(user)}
                            >
                                <span className="person-avatar" aria-hidden="true">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</span>
                                <span className="person-row-copy">
                                    <strong>{user.displayName}</strong>
                                    <small>{subtitle}</small>
                                </span>
                                {user.role === 'superadmin' && <Shield size={14} className="person-admin-icon" aria-label="管理员" />}
                                <span className={`status-dot ${user.isActive === false ? 'off' : 'on'}`} role="img" aria-label={user.isActive === false ? '已停用' : '已启用'} />
                            </button>
                        </li>
                    );
                })}
                {filteredUsers.length === 0 && <li className="people-empty">没有符合条件的人员</li>}
            </ul>
        </aside>
    );
}
