import React, { useContext, useState } from 'react';
import { SubscriptionContext } from './SubscriptionContext';
import {
  FileSpreadsheet,
  LayoutDashboard,
  Settings,
  ShoppingBasket,
  UsersRound,
  ClipboardList,
  WalletCards,
  Archive,
  FileStack,
  Cloud,
  CreditCard,
} from 'lucide-react';

export default function WorkspaceSidebar({ activeView, onNavigate, workspaceMode = 'business' }) {
  const account = useContext(SubscriptionContext);
  const [businessError, setBusinessError] = useState('');
  const currentBusiness = account?.businesses?.find(business => business.is_current);
  const commonItems = [
    { id: 'overview', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'clients', label: 'Clients', icon: UsersRound },
    { id: 'billing', label: 'Billing', icon: FileSpreadsheet },
    { id: 'payments', label: 'Payments', icon: WalletCards },
    { id: 'organizer', label: 'Organizer', icon: Archive },
    { id: 'generator', label: 'Invoice Generator', icon: FileSpreadsheet },
    { id: 'subscription', label: 'Subscription', icon: CreditCard },
  ];
  const modeItems = workspaceMode === 'retail'
    ? [{ id: 'retail', label: 'Retail billing', icon: ShoppingBasket }]
    : [
        { id: 'purchase-orders', label: 'Purchase orders', icon: ClipboardList },
        { id: 'quotations', label: 'Quotations', icon: FileStack },
      ];
  const items = [...commonItems, ...modeItems];

  return (
    <aside className="workspace-sidebar">
      <div className="workspace-sidebar-header">
        <div className="workspace-brand-mark">
          <img src="/logo.svg" alt="" />
        </div>
        <div className="workspace-brand-copy">
          <strong>iCanBill</strong>
          <span>Billing workspace</span>
        </div>
      </div>
      <div className="workspace-sidebar-section">Workspace</div>
      {account?.businesses?.length > 0 && (
        <div style={{ padding: '0 14px 14px' }}>
          <label style={{ display: 'grid', gap: 6, color: '#687486', fontSize: 11, fontWeight: 700 }}>
            BUSINESS
            <select
              aria-label="Select business"
              value={currentBusiness?.organization_id || ''}
              onChange={async event => {
                setBusinessError('');
                try {
                  await account.selectBusiness(event.target.value);
                } catch (error) {
                  setBusinessError(error.message || 'Could not switch business.');
                }
              }}
              style={{ width: '100%', minHeight: 38, border: '1px solid #d9e2e8', borderRadius: 8, padding: '0 8px', color: '#172033', background: '#fff' }}
            >
              {account.businesses.map(business => (
                <option key={business.organization_id} value={business.organization_id}>
                  {business.business_name} · {business.member_role}
                </option>
              ))}
            </select>
          </label>
          {businessError && <small role="alert" style={{ display: 'block', marginTop: 6, color: '#b91c1c' }}>{businessError}</small>}
        </div>
      )}
      <nav className="workspace-nav" aria-label="Workspace navigation">
        {items.map(({ id, label, icon: Icon }) => {
          const active = activeView === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onNavigate(id)}
              className={`workspace-nav-item${active ? ' active' : ''}`}
              aria-current={active ? 'page' : undefined}
            >
              <Icon size={18} strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>
      <div className="workspace-sidebar-footer">
        <div className="workspace-local-card">
          <Cloud size={17} />
          <span>
            <strong>Cloud workspace</strong>
            <small>Billing data syncs to your account</small>
          </span>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('settings')}
          className={`workspace-nav-item${activeView === 'settings' ? ' active' : ''}`}
          aria-current={activeView === 'settings' ? 'page' : undefined}
        >
          <Settings size={18} strokeWidth={1.8} />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  );
}
