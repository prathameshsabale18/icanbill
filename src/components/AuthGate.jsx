import React, { useEffect, useRef, useState } from 'react';
import { getDeviceSessionIds, localData } from '../localDataClient';
import { supabase } from '../supabaseClient';
import { SUBSCRIPTION_PLANS } from '../data/subscriptionPlans';
import { SubscriptionContext } from './SubscriptionContext';
import SubscriptionPricing from './SubscriptionPricing';
import SubscriptionDashboard from './SubscriptionDashboard';

function isMissingRpc(error, name) {
  return error?.code === 'PGRST202'
    || new RegExp(`Could not find the function public\\.${name}`, 'i').test(error?.message || '');
}

function legacyBusiness(organizationId, subscription) {
  return [{
    organization_id: organizationId,
    business_name: 'Current business',
    member_role: 'owner',
    permissions: {},
    plan_code: subscription?.plan_code || null,
    subscription_status: subscription?.status || 'active',
    starts_at: subscription?.starts_at || null,
    ends_at: subscription?.ends_at || null,
    billing_cycle: subscription?.billing_cycle || null,
    currency: subscription?.currency || null,
    is_current: true,
    read_only: Boolean(subscription?.read_only),
  }];
}

async function getBusinesses(deviceId, organizationId, subscription) {
  const { data, error } = await supabase.rpc('get_my_businesses', {
    p_device_id: deviceId,
  });
  if (!error) return data || [];
  if (isMissingRpc(error, 'get_my_businesses')) {
    return legacyBusiness(organizationId, subscription);
  }
  throw new Error(error.message);
}

async function establishAccountAccess(userId, deviceId, tabId, replaceOldestDevice) {
  const { data: organizationId, error: organizationError } = await supabase.rpc('ensure_current_organization');
  if (organizationError) throw new Error(organizationError.message);

  const { error: claimError } = await supabase.rpc('claim_auth_session', {
    p_device_id: deviceId,
    p_replace_oldest: replaceOldestDevice,
  });
  if (claimError) throw new Error(claimError.message);

  const { error: deviceSessionError } = await supabase.rpc('claim_device_session', {
    p_device_id: deviceId,
    p_tab_id: tabId,
  });
  if (deviceSessionError) throw new Error(deviceSessionError.message);

  const { data: subscription, error: statusError } = await supabase.rpc('get_subscription_status', {
    p_device_id: deviceId,
  });
  if (statusError) throw new Error(statusError.message);

  const businesses = await getBusinesses(deviceId, organizationId, subscription);

  const migration = await localData.migrateLegacyData(userId);
  return { subscription, businesses, organizationId, migration };
}

function getSessionIdentity(session) {
  if (!session?.user?.id) return null;
  const tokenPayload = session.access_token?.split('.')[1];
  if (!tokenPayload) return `${session.user.id}:unknown`;

  try {
    const base64 = tokenPayload.replace(/-/g, '+').replace(/_/g, '/');
    const paddedBase64 = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const claims = JSON.parse(globalThis.atob(paddedBase64));
    return `${session.user.id}:${claims.session_id || tokenPayload}`;
  } catch {
    return `${session.user.id}:${tokenPayload}`;
  }
}

export default function AuthGate({ children }) {
  const [session, setSession] = useState(null);
  const [sessionIdentity, setSessionIdentity] = useState(null);
  const [loading, setLoading] = useState(true);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessError, setAccessError] = useState('');
  const [deviceLimitReached, setDeviceLimitReached] = useState(false);
  const [accessAttempt, setAccessAttempt] = useState(0);
  const [subscription, setSubscription] = useState(null);
  const [businesses, setBusinesses] = useState([]);
  const [mode, setMode] = useState('welcome');
  const [trialSelection, setTrialSelection] = useState(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const replaceOldestDeviceRef = useRef(false);
  const sessionIdentityRef = useRef(null);
  const sessionUserId = session?.user?.id;

  useEffect(() => {
    let mounted = true;
    supabase.auth.getSession().then(({ data, error: sessionError }) => {
      if (!mounted) return;
      if (sessionError) setError(sessionError.message);
      const identity = getSessionIdentity(data.session);
      sessionIdentityRef.current = identity;
      setSessionIdentity(identity);
      setSession(data.session);
      setAccessLoading(Boolean(data.session));
      setLoading(false);
    }).catch(sessionError => {
      if (!mounted) return;
      setError(sessionError.message);
      setAccessLoading(false);
      setLoading(false);
    });

    const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
      const nextIdentity = getSessionIdentity(nextSession);
      const identityChanged = nextIdentity !== sessionIdentityRef.current;
      sessionIdentityRef.current = nextIdentity;
      setSession(nextSession);
      if (!identityChanged) return;
      setSessionIdentity(nextIdentity);
      setAccessLoading(Boolean(nextSession));
      setAccessError('');
      setDeviceLimitReached(false);
      replaceOldestDeviceRef.current = false;
      setSubscription(null);
    });
    return () => {
      mounted = false;
      data.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!sessionUserId || !sessionIdentity) return undefined;

    let mounted = true;
    let heartbeat;
    let deviceId;
    let tabId;
    let organizationId;
    const replaceOldestDevice = replaceOldestDeviceRef.current;
    replaceOldestDeviceRef.current = false;

    const activateSession = async () => {
      if (!mounted) return;
      ({ deviceId, tabId } = getDeviceSessionIds());
      const { subscription: currentSubscription, businesses: currentBusinesses, organizationId: currentOrganizationId, migration } = await establishAccountAccess(
        sessionUserId,
        deviceId,
        tabId,
        replaceOldestDevice
      );
      if (!mounted) return;
      organizationId = currentOrganizationId;
      setSubscription(currentSubscription);
      setBusinesses(currentBusinesses);
      setDeviceLimitReached(false);
      const accessNotice = replaceOldestDevice
        ? 'The least recently used registered browser profile was replaced.'
        : '';
      setNotice([accessNotice, migration.warning].filter(Boolean).join(' '));

      heartbeat = window.setInterval(async () => {
        try {
          const { error: deviceSessionError } = await supabase.rpc('claim_device_session', {
            p_device_id: deviceId,
            p_tab_id: tabId,
          });
          if (deviceSessionError) throw new Error(deviceSessionError.message);

          const { data, error: statusError } = await supabase.rpc('get_subscription_status', {
            p_device_id: deviceId,
          });
          if (statusError) throw new Error(statusError.message);
          const currentBusinesses = await getBusinesses(deviceId, organizationId, data);
          if (mounted) {
            setSubscription(data);
            setBusinesses(currentBusinesses || []);
          }
        } catch (heartbeatError) {
          if (mounted) {
            setAccessError(heartbeatError.message);
            setSubscription(null);
          }
        }
      }, 30000);
    };

    activateSession().then(() => {
      if (mounted) setAccessLoading(false);
    }).catch(accessSetupError => {
      if (mounted) {
        if (accessSetupError.message.includes('DEVICE_LIMIT_REACHED')) {
          setDeviceLimitReached(true);
          setAccessError('');
        } else {
          setAccessError(accessSetupError.message);
        }
        setAccessLoading(false);
      }
    });

    return () => {
      mounted = false;
      if (heartbeat) window.clearInterval(heartbeat);
    };
  }, [sessionIdentity, sessionUserId, accessAttempt]);

  const submit = async event => {
    event.preventDefault();
    setError('');
    setNotice('');
    setSubmitting(true);

    try {
      if (mode === 'sign-in') {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        });
        if (signInError) throw signInError;
        return;
      }

      const isTrialSignup = mode === 'trial-sign-up';
      if (!isTrialSignup && !activationCode.trim()) throw new Error('invalid activation key');
      const { error: signUpError } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: isTrialSignup
            ? {
              subscription_plan: trialSelection.planId,
              subscription_currency: trialSelection.currency,
              subscription_billing_cycle: trialSelection.billingCycle,
            }
            : { activation_code: activationCode.trim() },
        },
      });
      if (signUpError) {
        const isInvalidActivationKey = !isTrialSignup && (
          signUpError.message === 'Database error saving new user'
          || /activation code/i.test(signUpError.message)
        );
        throw new Error(isInvalidActivationKey ? 'invalid activation key' : signUpError.message);
      }
      setMode('sign-in');
      setPassword('');
      setActivationCode('');
      setNotice(isTrialSignup
        ? 'Your 7-day free trial is ready. Check your email to confirm your account, then sign in.'
        : 'Account created. Check your email to confirm your account, then sign in.');
    } catch (submitError) {
      setError(submitError.message);
    } finally {
      setSubmitting(false);
    }
  };

  const replaceOldestDevice = () => {
    replaceOldestDeviceRef.current = true;
    setDeviceLimitReached(false);
    setAccessLoading(true);
    setAccessAttempt(attempt => attempt + 1);
  };

  const redeemSubscriptionCode = async code => {
    setError('');
    setNotice('');
    setSubmitting(true);
    try {
      const { deviceId } = getDeviceSessionIds();
      const { data, error: redeemError } = await supabase.rpc('redeem_subscription_code', {
        p_code: code.trim(),
        p_device_id: deviceId,
      });
      if (redeemError) throw redeemError;
      const migration = await localData.migrateLegacyData(session.user.id);
      setSubscription(current => ({
        ...current,
        active: true,
        status: 'active',
        ends_at: data.ends_at,
        days_remaining: Math.ceil((new Date(data.ends_at).getTime() - Date.now()) / 86400000),
        expiry_reminder_due: false,
      }));
      setActivationCode('');
      setNotice(migration.warning || 'Subscription renewed for 30 days.');
      return true;
    } catch (redeemError) {
      setError(redeemError.message);
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const selectBusiness = async organizationId => {
    const { deviceId } = getDeviceSessionIds();
    const { error: selectError } = await supabase.rpc('set_active_business', {
      p_organization_id: organizationId,
      p_device_id: deviceId,
    });
    if (selectError) throw new Error(selectError.message);
    const [{ data: nextSubscription, error: statusError }, { data: nextBusinesses, error: businessesError }] = await Promise.all([
      supabase.rpc('get_subscription_status', { p_device_id: deviceId }),
      supabase.rpc('get_my_businesses', { p_device_id: deviceId }),
    ]);
    if (statusError) throw new Error(statusError.message);
    if (businessesError) throw new Error(businessesError.message);
    setSubscription(nextSubscription);
    setBusinesses(nextBusinesses || []);
    // Existing screens load their records on mount; reload them against the
    // newly selected server-side business context.
    window.location.reload();
  };

  const createBusiness = async ({ name, workspaceMode }) => {
    const { deviceId } = getDeviceSessionIds();
    const { data: organizationId, error: createError } = await supabase.rpc('create_business', {
      p_name: name,
      p_workspace_mode: workspaceMode,
      p_device_id: deviceId,
    });
    if (createError) throw new Error(createError.message);
    await selectBusiness(organizationId);
  };

  const signOut = async () => {
    setAccessError('');
    try {
      // Local scope removes the browser session even when the server is offline.
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
    } catch (signOutError) {
      setAccessError(signOutError.message || 'Could not clear the local sign-in session.');
    }
  };

  if (loading || (session && accessLoading)) {
    return (
      <div style={pageStyle}>
        <div style={cardStyle}>Opening iCanBill securely…</div>
      </div>
    );
  }

  if (session && deviceLimitReached) {
    return (
      <div style={pageStyle}>
        <div style={cardStyle}>
          <div style={brandStyle}>ICANBILL</div>
          <h1 style={headingStyle}>Device limit reached</h1>
          <p style={descriptionStyle}>
            This subscription is already active on another browser or device. You can replace
            that browser profile with this one.
          </p>
          <button type="button" onClick={replaceOldestDevice} style={primaryButton}>
            Replace active device and continue
          </button>
          <button type="button" onClick={signOut} style={secondaryButton}>Sign out</button>
        </div>
      </div>
    );
  }

  if (!session) {
    if (mode === 'welcome') {
      return (
        <div style={pageStyle}>
          <section style={cardStyle}>
            <div style={brandStyle}>ICANBILL</div>
            <h1 style={headingStyle}>How would you like to get started?</h1>
            <p style={descriptionStyle}>
              Choose the option that matches your account. You can sign in to an existing workspace at any time.
            </p>
            <div style={accessChoicesStyle}>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setNotice('');
                  setMode('sign-up');
                }}
                style={accessChoiceSecondaryStyle}
              >
                <strong>I have an activation code</strong>
                <span>Set up your account using the code you received.</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setNotice('');
                  setMode('pricing');
                }}
                style={accessChoicePrimaryStyle}
              >
                <strong>Start a 7-day free trial</strong>
                <span>Choose a plan, then create your account. No payment is taken during the trial.</span>
              </button>
            </div>
            <button type="button" onClick={() => setMode('sign-in')} style={secondaryButton}>
              Already have an account? Sign in
            </button>
          </section>
        </div>
      );
    }

    if (mode === 'pricing') {
      return (
        <SubscriptionPricing
          onStartTrial={(planId, currency, billingCycle) => {
            setTrialSelection({ planId, currency, billingCycle });
            setError('');
            setNotice('');
            setMode('trial-sign-up');
          }}
          onSignIn={() => {
            setError('');
            setNotice('');
            setMode('sign-in');
          }}
        />
      );
    }

    const trialPlan = SUBSCRIPTION_PLANS.find(plan => plan.id === trialSelection?.planId);
    return (
      <div style={pageStyle}>
        <form onSubmit={submit} style={cardStyle}>
          <div style={brandStyle}>ICANBILL</div>
          <h1 style={headingStyle}>
            {mode === 'sign-in'
              ? 'Sign in to your workspace'
              : mode === 'trial-sign-up'
                ? 'Start your 7-day free trial'
                : 'Activate your account'}
          </h1>
          <p style={descriptionStyle}>
            {mode === 'sign-in'
              ? 'Sign in with your account email and password to open your iCanBill workspace.'
              : mode === 'trial-sign-up'
                ? `Create your account to start the ${trialPlan?.name || 'selected'} plan trial. No payment is taken during the trial.`
                : 'Enter the activation code and the email address it was issued to.'}
          </p>
          {mode === 'trial-sign-up' && (
            <div style={selectedPlanStyle}>
              <strong>{trialPlan?.name || 'Selected plan'}</strong>
              <span>
                {trialSelection?.currency === 'USD' ? 'International · USD' : 'India · INR'}
                {' · '}{trialSelection?.billingCycle === 'annual' ? 'Annual' : 'Monthly'} · 7 days free
              </span>
            </div>
          )}
          {mode === 'sign-up' && (
            <label style={fieldStyle}>
              Activation code
              <input
                required
                value={activationCode}
                onChange={event => setActivationCode(event.target.value)}
                style={inputStyle}
                autoComplete="one-time-code"
              />
            </label>
          )}
          <label style={fieldStyle}>
            Work email
            <input
              required
              type="email"
              value={email}
              onChange={event => setEmail(event.target.value)}
              style={inputStyle}
              autoComplete="email"
            />
          </label>
          <label style={fieldStyle}>
            {mode === 'sign-in' ? 'Password' : 'Create a password'}
            <input
              required
              type="password"
              minLength={8}
              value={password}
              onChange={event => setPassword(event.target.value)}
              style={inputStyle}
              autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
            />
          </label>
          {error && <div role="alert" style={errorStyle}>{error}</div>}
          {notice && <div role="status" style={noticeStyle}>{notice}</div>}
          <button type="submit" disabled={submitting} style={primaryButton}>
            {submitting
              ? 'Please wait…'
              : mode === 'sign-in'
                ? 'Sign in'
                : mode === 'trial-sign-up'
                  ? 'Create account and start trial'
                  : 'Activate and create password'}
          </button>
          <button
            type="button"
            onClick={() => {
              setError('');
              setNotice('');
              setMode(mode === 'sign-in' ? 'welcome' : 'sign-in');
            }}
            style={secondaryButton}
          >
            {mode === 'sign-in' ? 'Back to access options' : 'Already have an account? Sign in'}
          </button>
          {mode === 'trial-sign-up' && (
            <button type="button" onClick={() => setMode('pricing')} style={secondaryButton}>
              Choose a different plan
            </button>
          )}
        </form>
      </div>
    );
  }

  if (accessError) {
    return (
      <AccessMessage
        title="This account is not available in this session"
        message={accessError}
        onSignOut={signOut}
      />
    );
  }

  if (!subscription?.active && !subscription?.read_only) {
    return (
      <SubscriptionContext.Provider value={{ subscription, businesses, selectBusiness, createBusiness, redeemCode: redeemSubscriptionCode, notice, error, submitting }}>
        <SubscriptionDashboard
          subscription={subscription}
          onRedeemCode={redeemSubscriptionCode}
          error={error}
          submitting={submitting}
          onNavigate={() => {}}
          workspaceMode="business"
        />
      </SubscriptionContext.Provider>
    );
    /*
    return (
      <div style={pageStyle}>
        <form onSubmit={redeemCode} style={cardStyle}>
          <div style={brandStyle}>ICANBILL</div>
          <h1 style={headingStyle}>Trial or subscription ended</h1>
          <p style={descriptionStyle}>
            Your workspace is locked. Use the subscription screen to renew securely.
          </p>
          {businesses.length > 1 && (
            <label style={fieldStyle}>
              Select a business
              <select
                value={businesses.find(business => business.is_current)?.organization_id || ''}
                onChange={event => selectBusiness(event.target.value).catch(selectError => setError(selectError.message))}
                style={inputStyle}
              >
                {businesses.map(business => (
                  <option key={business.organization_id} value={business.organization_id}>
                    {business.business_name} — {business.subscription_status}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label style={fieldStyle}>
            Renewal code
            <input
              required
              value={activationCode}
              onChange={event => setActivationCode(event.target.value)}
              style={inputStyle}
              autoComplete="one-time-code"
            />
          </label>
          {error && <div role="alert" style={errorStyle}>{error}</div>}
          {notice && <div role="status" style={noticeStyle}>{notice}</div>}
          <button type="submit" disabled={submitting} style={primaryButton}>
            {submitting ? 'Please wait…' : 'Renew for 30 days'}
          </button>
          <button type="button" onClick={signOut} style={secondaryButton}>Sign out</button>
        </form>
      </div>
    );
    */
  }

  return (
    <>
      {subscription.expiry_reminder_due && (
        <div role="status" style={reminderStyle}>
          Your subscription ends in {subscription.days_remaining} day{subscription.days_remaining === 1 ? '' : 's'}.
          Renew now to keep using iCanBill without interruption.
        </div>
      )}
      {subscription.status === 'trialing' && (
        <div role="status" style={reminderStyle}>
          Your 7-day {subscription.plan_code || ''} trial has {subscription.days_remaining} day{subscription.days_remaining === 1 ? '' : 's'} remaining.
        </div>
      )}
      {subscription.read_only && (
        <div role="status" style={reminderStyle}>
          This business is in its 30-day read-only period. Renew to make changes. Its data will not be automatically deleted.
        </div>
      )}
      {notice && <div role="status" style={noticeStyle}>{notice}</div>}
      <SubscriptionContext.Provider value={{
        subscription,
        businesses,
        selectBusiness,
        createBusiness,
        redeemCode: redeemSubscriptionCode,
        notice,
        error,
        submitting,
      }}>
        {children}
      </SubscriptionContext.Provider>
    </>
  );
}

function AccessMessage({ title, message, onSignOut }) {
  return (
    <div style={pageStyle}>
      <div style={cardStyle}>
        <div style={brandStyle}>ICANBILL</div>
        <h1 style={headingStyle}>{title}</h1>
        <div role="alert" style={errorStyle}>{message}</div>
        <button type="button" onClick={onSignOut} style={primaryButton}>Sign out</button>
      </div>
    </div>
  );
}

const pageStyle = {
  minHeight: '100vh',
  display: 'grid',
  placeItems: 'center',
  padding: '20px',
  background: 'linear-gradient(135deg, #edf7f5, #f3f3f4)',
};
const cardStyle = {
  width: 'min(430px, 100%)',
  padding: '28px',
  border: '1px solid #e3e9ef',
  borderRadius: '16px',
  background: '#fff',
  boxShadow: '0 24px 70px rgba(34, 52, 65, .12)',
};
const brandStyle = {
  color: '#305cff',
  fontSize: '11px',
  fontWeight: 800,
  letterSpacing: '1px',
};
const headingStyle = {
  margin: '8px 0 6px',
  fontSize: '25px',
  color: '#1a1a1e',
};
const descriptionStyle = {
  margin: '0 0 18px',
  color: '#687486',
  fontSize: '13px',
  lineHeight: 1.5,
};
const selectedPlanStyle = {
  display: 'flex',
  justifyContent: 'space-between',
  gap: '12px',
  marginBottom: '16px',
  padding: '12px',
  border: '1px solid #d6e8e5',
  borderRadius: '9px',
  background: '#f4fbf9',
  color: '#305cff',
  fontSize: '12px',
};
const accessChoicesStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
  gap: '10px',
  margin: '20px 0 12px',
};
const accessChoiceStyle = {
  display: 'grid',
  gap: '7px',
  minHeight: '100px',
  padding: '15px',
  borderRadius: '10px',
  textAlign: 'left',
  cursor: 'pointer',
};
const accessChoicePrimaryStyle = {
  ...accessChoiceStyle,
  border: '1px solid #305cff',
  background: '#305cff',
  color: '#fff',
};
const accessChoiceSecondaryStyle = {
  ...accessChoiceStyle,
  border: '1px solid #d9e2e8',
  background: '#fff',
  color: '#1a1a1e',
};
const fieldStyle = {
  display: 'grid',
  gap: '7px',
  color: '#475569',
  fontSize: '12px',
  fontWeight: 700,
  marginBottom: '12px',
};
const inputStyle = {
  width: '100%',
  height: '44px',
  border: '1px solid #d9e2e8',
  borderRadius: '8px',
  padding: '0 12px',
  fontSize: '14px',
};
const primaryButton = {
  width: '100%',
  height: '44px',
  border: 0,
  borderRadius: '8px',
  background: '#305cff',
  color: '#fff',
  fontWeight: 800,
  cursor: 'pointer',
};
const secondaryButton = {
  width: '100%',
  marginTop: '10px',
  border: 0,
  background: 'transparent',
  color: '#305cff',
  fontSize: '12px',
  cursor: 'pointer',
};
const errorStyle = {
  marginBottom: '12px',
  padding: '10px',
  borderRadius: '8px',
  background: '#fef2f2',
  color: '#b91c1c',
  fontSize: '12px',
};
const noticeStyle = {
  marginBottom: '12px',
  padding: '10px',
  borderRadius: '8px',
  background: '#ecfdf5',
  color: '#48691b',
  fontSize: '12px',
};
const reminderStyle = {
  padding: '10px 20px',
  background: '#fff7df',
  color: '#805b00',
  fontSize: '13px',
  fontWeight: 700,
  textAlign: 'center',
};
