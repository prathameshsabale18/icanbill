import React, { useCallback, useContext, useEffect, useState } from 'react';
import { BriefcaseBusiness, Store } from 'lucide-react';
import WorkspaceSidebar from './WorkspaceSidebar';
import { SubscriptionContext } from './SubscriptionContext';
import { supabase } from '../supabaseClient';

const modes = [
  {
    id: 'retail',
    title: 'Retail Mode',
    description: 'Fast barcode checkout, product search, and stock management.',
    icon: Store,
  },
  {
    id: 'business',
    title: 'Business Mode',
    description: 'Customer work, order tracking, and AI-assisted PO-to-invoice creation.',
    icon: BriefcaseBusiness,
  },
];

export default function WorkspaceSettings({
  workspaceMode,
  onWorkspaceModeChange,
  onNavigate,
}) {
  const account = useContext(SubscriptionContext);
  const [team, setTeam] = useState({ members: [], max_users: 0, member_count: 0, can_manage: false });
  const [teamError, setTeamError] = useState('');
  const [teamNotice, setTeamNotice] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('staff');
  const [canWrite, setCanWrite] = useState(false);
  const [canUseAI, setCanUseAI] = useState(false);
  const [canManageMembers, setCanManageMembers] = useState(false);
  const [canManageBilling, setCanManageBilling] = useState(false);
  const [newBusinessName, setNewBusinessName] = useState('');
  const [newBusinessMode, setNewBusinessMode] = useState('business');
  const [creatingBusiness, setCreatingBusiness] = useState(false);
  const activeBusinessId = account?.businesses?.find(business => business.is_current)?.organization_id;

  const loadTeam = useCallback(async () => {
    const { data, error } = await supabase.rpc('get_business_team');
    if (error) {
      setTeamError(error.message);
    } else {
      setTeam(data || { members: [], max_users: 0, member_count: 0, can_manage: false });
      setTeamError('');
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(loadTeam, 0);
    return () => window.clearTimeout(timer);
  }, [activeBusinessId, loadTeam]);

  const addTeamMember = async event => {
    event.preventDefault();
    setTeamError('');
    setTeamNotice('');
    const permissions = {
      'workspace.write': canWrite,
      'members.manage': canManageMembers,
      'billing.manage': canManageBilling,
      'ai.use': canUseAI,
    };
    const { error } = await supabase.rpc('add_business_member', {
      p_email: email.trim(),
      p_role: role,
      p_permissions: permissions,
    });
    if (error) {
      setTeamError(error.message);
      return;
    }
    setEmail('');
    setTeamNotice('The account now has access to this business.');
    await loadTeam();
  };

  const removeTeamMember = async userId => {
    setTeamError('');
    setTeamNotice('');
    const { error } = await supabase.rpc('remove_business_member', { p_user_id: userId });
    if (error) {
      setTeamError(error.message);
      return;
    }
    setTeamNotice('Business access was removed.');
    await loadTeam();
  };

  const createBusiness = async event => {
    event.preventDefault();
    setTeamError('');
    setTeamNotice('');
    setCreatingBusiness(true);
    try {
      await account.createBusiness({ name: newBusinessName.trim(), workspaceMode: newBusinessMode });
    } catch (createError) {
      setTeamError(createError.message || 'Could not create the business.');
      setCreatingBusiness(false);
    }
  };

  return (
    <div className="workspace-settings-shell">
      <WorkspaceSidebar
        activeView="settings"
        onNavigate={onNavigate}
        workspaceMode={workspaceMode}
      />
      <main className="workspace-settings-main">
        <div style={{ maxWidth: '900px', margin: '0 auto' }}>
          <div style={{ marginBottom: '24px' }}>
            <div style={{ color: '#087d73', fontSize: '11px', fontWeight: 800, letterSpacing: '.08em' }}>
              ICANBILL / PREFERENCES
            </div>
            <h1 style={{ margin: '8px 0', color: '#172033', fontSize: '28px' }}>Workspace settings</h1>
            <p style={{ margin: 0, color: '#687486' }}>
              Choose the tools shown for your business. Switching modes keeps your customers, products, orders, and invoices unchanged.
            </p>
          </div>
          <section aria-labelledby="workspace-mode-heading" style={{ padding: '24px', border: '1px solid #e3e9ef', borderRadius: '14px', background: '#fff' }}>
            <h2 id="workspace-mode-heading" style={{ margin: '0 0 6px', color: '#172033', fontSize: '18px' }}>Workspace mode</h2>
            <p style={{ margin: '0 0 18px', color: '#788496', fontSize: '13px' }}>You can switch modes at any time from Settings.</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
              {modes.map(({ id, title, description, icon: Icon }) => {
                const selected = workspaceMode === id;
                return (
                  <label
                    key={id}
                    style={{
                      display: 'flex',
                      gap: '14px',
                      alignItems: 'flex-start',
                      padding: '18px',
                      border: `1px solid ${selected ? '#087d73' : '#e3e9ef'}`,
                      borderRadius: '11px',
                      background: selected ? '#f0faf8' : '#fff',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="radio"
                      name="workspace_mode"
                      value={id}
                      checked={selected}
                      onChange={() => onWorkspaceModeChange(id)}
                      style={{ marginTop: '3px', accentColor: '#087d73' }}
                    />
                    <Icon size={20} color={selected ? '#087d73' : '#657184'} />
                    <span>
                      <strong style={{ display: 'block', marginBottom: '5px', color: '#172033', fontSize: '14px' }}>{title}</strong>
                      <span style={{ display: 'block', color: '#788496', fontSize: '12px', lineHeight: 1.5 }}>{description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div role="status" style={{ marginTop: '18px', color: '#087d73', fontSize: '12px', fontWeight: 600 }}>
              Current mode: {workspaceMode === 'retail' ? 'Retail' : 'Business'}
            </div>
          </section>

          <section aria-labelledby="new-business-heading" style={{ marginTop: 18, padding: 24, border: '1px solid #e3e9ef', borderRadius: 14, background: '#fff' }}>
            <h2 id="new-business-heading" style={{ margin: '0 0 6px', color: '#172033', fontSize: 18 }}>Add a business</h2>
            <p style={{ margin: '0 0 18px', color: '#788496', fontSize: 13 }}>Each business has separate data, team members, storage, AI credits, and its own subscription. New businesses do not inherit a trial or plan.</p>
            <form onSubmit={createBusiness} style={{ display: 'grid', gap: 12, maxWidth: 460 }}>
              <label style={fieldLabelStyle}>Business name
                <input required minLength="2" maxLength="160" value={newBusinessName} onChange={event => setNewBusinessName(event.target.value)} style={fieldInputStyle} />
              </label>
              <label style={fieldLabelStyle}>Starting workspace
                <select value={newBusinessMode} onChange={event => setNewBusinessMode(event.target.value)} style={fieldInputStyle}>
                  <option value="business">Business</option><option value="retail">Retail</option>
                </select>
              </label>
              <button type="submit" disabled={creatingBusiness} style={{ justifySelf: 'start', border: 0, borderRadius: 8, padding: '10px 14px', background: '#087d73', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>
                {creatingBusiness ? 'Creating…' : 'Create business and choose a plan'}
              </button>
            </form>
          </section>

          <section aria-labelledby="business-team-heading" style={{ marginTop: 18, padding: 24, border: '1px solid #e3e9ef', borderRadius: 14, background: '#fff' }}>
            <h2 id="business-team-heading" style={{ margin: '0 0 6px', color: '#172033', fontSize: 18 }}>Business team</h2>
            <p style={{ margin: '0 0 18px', color: '#788496', fontSize: 13 }}>
              Each business has its own team and user limit. Add accounts that already use iCanBill; email invitations are not enabled yet.
            </p>
            <>
                <p style={{ color: '#475569', fontSize: 13 }}>{team.member_count} of {team.max_users} plan seats used</p>
                <div style={{ display: 'grid', gap: 8 }}>
                  {team.members.map(member => (
                    <div key={member.user_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: 12, border: '1px solid #e3e9ef', borderRadius: 9 }}>
                      <div>
                        <strong style={{ display: 'block', color: '#172033', fontSize: 13 }}>{member.display_name || member.email || 'Business member'}</strong>
                        <small style={{ display: 'block', marginTop: 3, color: '#788496', fontSize: 11 }}>{permissionSummary(member)}</small>
                        <span style={{ color: '#788496', fontSize: 12 }}>{member.email} · {member.role}</span>
                      </div>
                      {team.can_manage && member.role !== 'owner' && (
                        <button type="button" onClick={() => removeTeamMember(member.user_id)} style={{ border: '1px solid #e3e9ef', borderRadius: 7, padding: '7px 10px', background: '#fff', color: '#b91c1c', cursor: 'pointer' }}>
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                {team.can_manage && !account?.subscription?.read_only && (
                  <form onSubmit={addTeamMember} style={{ display: 'grid', gap: 12, marginTop: 20, paddingTop: 18, borderTop: '1px solid #e3e9ef' }}>
                    <h3 style={{ margin: 0, color: '#172033', fontSize: 15 }}>Add or update a member</h3>
                    <label style={fieldLabelStyle}>Account email
                      <input required type="email" value={email} onChange={event => setEmail(event.target.value)} style={fieldInputStyle} />
                    </label>
                    <label style={fieldLabelStyle}>Role
                      <select value={role} onChange={event => {
                        const nextRole = event.target.value;
                        setRole(nextRole);
                        setCanWrite(nextRole !== 'staff');
                        setCanUseAI(nextRole !== 'staff');
                        setCanManageMembers(nextRole === 'admin');
                        setCanManageBilling(nextRole === 'admin');
                      }} style={fieldInputStyle}>
                        {account?.businesses?.find(business => business.is_current)?.member_role === 'owner' && <option value="admin">Admin</option>}
                        <option value="manager">Manager</option>
                        <option value="staff">Staff</option>
                      </select>
                    </label>
                    <div style={{ display: 'grid', gap: 10 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 9, color: '#475569', fontSize: 13 }}>
                        <input type="checkbox" checked={canWrite} onChange={event => setCanWrite(event.target.checked)} />
                        Allow workspace changes
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 9, color: '#475569', fontSize: 13 }}>
                        <input type="checkbox" checked={canUseAI} onChange={event => setCanUseAI(event.target.checked)} />
                        Allow AI credit use
                      </label>
                      {role === 'admin' && <>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 9, color: '#475569', fontSize: 13 }}>
                          <input type="checkbox" checked={canManageMembers} onChange={event => setCanManageMembers(event.target.checked)} />
                          Allow team management
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 9, color: '#475569', fontSize: 13 }}>
                          <input type="checkbox" checked={canManageBilling} onChange={event => setCanManageBilling(event.target.checked)} />
                          Allow subscription management
                        </label>
                      </>}
                    </div>
                    <button type="submit" disabled={team.member_count >= team.max_users} style={{ justifySelf: 'start', border: 0, borderRadius: 8, padding: '10px 14px', background: '#087d73', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>
                      Add member
                    </button>
                    {team.member_count >= team.max_users && <span style={{ color: '#b91c1c', fontSize: 12 }}>This plan has no available seats.</span>}
                  </form>
                )}
            </>
            {teamError && <p role="alert" style={{ marginBottom: 0, color: '#b91c1c', fontSize: 13 }}>{teamError}</p>}
            {teamNotice && <p role="status" style={{ marginBottom: 0, color: '#047857', fontSize: 13 }}>{teamNotice}</p>}
          </section>
        </div>
      </main>
    </div>
  );
}

const fieldLabelStyle = { display: 'grid', gap: 6, color: '#475569', fontSize: 12, fontWeight: 700 };
const fieldInputStyle = { width: '100%', minHeight: 40, boxSizing: 'border-box', border: '1px solid #d9e2e8', borderRadius: 8, padding: '0 10px', color: '#172033', background: '#fff' };

function permissionSummary(member) {
  if (member.role === 'owner') return 'Full control';
  const permissions = member.permissions || {};
  const enabled = [
    permissions['workspace.write'] !== false && member.role !== 'staff' ? 'workspace' : permissions['workspace.write'] ? 'workspace' : null,
    permissions['ai.use'] !== false && member.role !== 'staff' ? 'AI' : permissions['ai.use'] ? 'AI' : null,
    permissions['members.manage'] ? 'team' : null,
    permissions['billing.manage'] ? 'billing' : null,
  ].filter(Boolean);
  return enabled.length ? `Access: ${enabled.join(', ')}` : 'Read-only access';
}
