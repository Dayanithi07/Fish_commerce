// Supabase Auth context with Google OAuth, Multi-Admin Management, and Role-Based Access Control
import { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react'
import { supabase, isSupabaseConfigured } from '../lib/supabase.js'
import { DEMO_ADMIN, SUPER_ADMIN } from '../config.js'
import { readJSON, writeJSON, removeKey } from '../utils/storage.js'
import { validateLogin, validateSignup } from '../utils/validators.js'

const AuthContext = createContext(null)

export const ADMIN_EMAILS = [
  SUPER_ADMIN.email.toLowerCase(),
  DEMO_ADMIN.email.toLowerCase(),
]

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => readJSON('session', null))
  const [loading, setLoading] = useState(true)

  // Secondary custom admins created via admin portal (excluding root SUPER_ADMIN / DEMO_ADMIN)
  const [registeredAdmins, setRegisteredAdmins] = useState(() => {
    return readJSON('custom_admins', []).filter(
      (a) => a?.email && !ADMIN_EMAILS.includes(a.email.toLowerCase())
    )
  })

  // Purge any accidental super-admin records from custom_admins on mount
  useEffect(() => {
    const rawCustom = readJSON('custom_admins', [])
    const cleaned = rawCustom.filter(
      (a) => a?.email && !ADMIN_EMAILS.includes(a.email.toLowerCase())
    )
    if (cleaned.length !== rawCustom.length) {
      writeJSON('custom_admins', cleaned)
      setRegisteredAdmins(cleaned)
    }
  }, [])

  // Sync profile details from Supabase public.profiles or session
  const syncProfile = useCallback(async (sessionUser) => {
    if (!sessionUser) {
      setUser(null)
      removeKey('session')
      return null
    }

    const email = sessionUser.email?.toLowerCase() || ''
    const isHardcodedAdmin = ADMIN_EMAILS.includes(email)

    let name =
      sessionUser.user_metadata?.full_name ||
      sessionUser.user_metadata?.name ||
      email.split('@')[0] ||
      'Aquarist'

    // DB profile role is the single source of truth (except for hardcoded ADMIN_EMAILS)
    let role = isHardcodedAdmin ? 'admin' : 'customer'
    let phone = ''
    let street = ''
    let city = ''
    let postalCode = ''
    let dbReached = false

    if (isSupabaseConfigured) {
      try {
        // Try fetching with extended columns; fall back to core columns if migration not applied yet
        let profile = null
        let profileError = null
        const { data: d1, error: e1 } = await supabase
          .from('profiles')
          .select('name, role, phone, street, city, postal_code')
          .eq('id', sessionUser.id)
          .maybeSingle()

        if (e1 && e1.code === 'PGRST204' || (e1 && e1.message?.includes('column'))) {
          // Extended columns don't exist yet — query core columns only
          const { data: d2, error: e2 } = await supabase
            .from('profiles')
            .select('name, role')
            .eq('id', sessionUser.id)
            .maybeSingle()
          profile = d2
          profileError = e2
        } else {
          profile = d1
          profileError = e1
        }

        if (!profileError && profile) {
          dbReached = true
          if (profile.name) name = profile.name
          // DB role is authoritative — only hardcoded admins override it
          role = isHardcodedAdmin ? 'admin' : (profile.role || 'customer')
          phone = profile.phone || ''
          street = profile.street || ''
          city = profile.city || ''
          postalCode = profile.postal_code || ''
        } else if (!profileError && !profile && isHardcodedAdmin) {
          dbReached = true
          // Ensure admin role recorded for hardcoded admin
          await supabase.from('profiles').upsert({
            id: sessionUser.id,
            name,
            email,
            role: 'admin',
          })
        } else if (!profileError && !profile) {
          dbReached = true
          // New user — create profile row as customer
          await supabase.from('profiles').upsert({
            id: sessionUser.id,
            name,
            email,
            role: 'customer',
          })
        }
      } catch (err) {
        console.warn('[AuthContext] Profile fetch warning:', err)
      }

      // Auto-claim pending admin invitation on login
      if (dbReached && role === 'customer') {
        try {
          const { data: claimResult } = await supabase.rpc('check_and_claim_admin_invite')
          if (claimResult?.claimed === true) {
            role = 'admin'
            console.info('[AuthContext] Admin invitation auto-claimed for', email)
          }
        } catch (claimErr) {
          // Non-critical: RPC might not exist yet if migration not applied
          console.warn('[AuthContext] check_and_claim_admin_invite not available:', claimErr.message)
        }
      }
    }

    // Only if DB was unreachable, check localStorage custom_admins as offline fallback
    if (!dbReached && !isHardcodedAdmin) {
      const customAdminList = readJSON('custom_admins', [])
      const isCustomAdmin = customAdminList.some((a) => a.email.toLowerCase() === email)
      if (isCustomAdmin) role = 'admin'
    }

    // Keep local custom_admins in sync with DB truth
    if (role === 'admin' && !isHardcodedAdmin) {
      const currentAdmins = readJSON('custom_admins', [])
      if (!currentAdmins.some((a) => a.email && a.email.toLowerCase() === email)) {
        writeJSON('custom_admins', [
          ...currentAdmins,
          { id: sessionUser.id, name, email, role: 'admin', status: 'active' },
        ])
      }
    } else if (role !== 'admin' && !isHardcodedAdmin && dbReached) {
      // User is NOT admin in DB — remove from local custom_admins cache
      const currentAdmins = readJSON('custom_admins', [])
      const cleaned = currentAdmins.filter((a) => a.email?.toLowerCase() !== email)
      if (cleaned.length !== currentAdmins.length) {
        writeJSON('custom_admins', cleaned)
      }
    }

    const userData = {
      id: sessionUser.id,
      name,
      email,
      role,
      phone,
      street,
      city,
      postalCode,
      avatarUrl: sessionUser.user_metadata?.avatar_url || null,
    }

    setUser(userData)
    writeJSON('session', userData)
    return userData
  }, [])

  // Initialize Supabase auth listener
  useEffect(() => {
    let mounted = true

    if (isSupabaseConfigured) {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (mounted) {
          if (session?.user) {
            syncProfile(session.user)
          }
          setLoading(false)
        }
      })

      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange(async (_event, session) => {
        if (mounted) {
          if (session?.user) {
            await syncProfile(session.user)
          } else {
            setUser(null)
            removeKey('session')
          }
          setLoading(false)
        }
      })

      return () => {
        mounted = false
        subscription.unsubscribe()
      }
    } else {
      setLoading(false)
    }
  }, [syncProfile])

  const isAuthenticated = !!user
  const isAdmin = user?.role === 'admin'

  /**
   * Log in with Email & Password
   */
  const login = useCallback(
    async (email, password) => {
      const trimmedEmail = (email || '').trim().toLowerCase()

      const validation = validateLogin({ email: trimmedEmail, password })
      if (!validation.valid) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid credentials format', details: validation.errors },
        }
      }

      // Primary path: Supabase Auth
      if (isSupabaseConfigured) {
        try {
          const { data, error } = await supabase.auth.signInWithPassword({
            email: trimmedEmail,
            password,
          })

          if (!error && data?.user) {
            const profile = await syncProfile(data.user)
            return { ok: true, user: profile }
          }

          // Surface specific Supabase auth errors (wrong password, email not confirmed, etc.)
          if (error) {
            const msg = error.message || ''
            const isNetworkFailure =
              error.status === 0 ||
              msg.includes('Failed to fetch') ||
              msg.includes('NetworkError') ||
              msg.includes('ERR_NAME_NOT_RESOLVED') ||
              msg.includes('timeout')

            if (isNetworkFailure) {
              console.warn('[login] Supabase network failure, trying local fallback:', msg)
            } else {
              return {
                ok: false,
                error: {
                  code: 'SUPABASE_AUTH',
                  message: msg.includes('Email not confirmed')
                    ? 'Please check your email inbox and confirm your account before signing in.'
                    : 'Incorrect email or password.',
                },
              }
            }
          }
        } catch (fetchErr) {
          // ERR_NAME_NOT_RESOLVED / network offline — fall through to local check
          console.warn('[login] Supabase unreachable, trying local fallback:', fetchErr.message)
        }
      }

      // Offline fallback: Check local registered accounts (active only during local offline development)
      if (import.meta.env.DEV && !isSupabaseConfigured) {
        // Built-in admin offline fallback when Supabase is not configured in local dev
        if (trimmedEmail === SUPER_ADMIN.email.toLowerCase() && password === 'Dayanithi@28') {
          const superAdminUser = {
            id: 'super_admin_dayanithi',
            name: SUPER_ADMIN.name,
            email: SUPER_ADMIN.email,
            role: 'admin',
          }
          setUser(superAdminUser)
          writeJSON('session', superAdminUser)
          return { ok: true, user: superAdminUser }
        }
        if (trimmedEmail === DEMO_ADMIN.email.toLowerCase() && password === 'admin123') {
          const demoAdminUser = {
            id: 'demo_admin_staff',
            name: DEMO_ADMIN.name,
            email: DEMO_ADMIN.email,
            role: 'admin',
          }
          setUser(demoAdminUser)
          writeJSON('session', demoAdminUser)
          return { ok: true, user: demoAdminUser }
        }

        // Compatibility lookup for existing offline custom admins
        const customAdmins = readJSON('custom_admins', [])
        const foundCustom = customAdmins.find(
          (a) => a.email?.toLowerCase() === trimmedEmail && a.password === password
        )
        if (foundCustom) {
          const customAdminUser = {
            id: foundCustom.id,
            name: foundCustom.name,
            email: foundCustom.email,
            role: 'admin',
          }
          setUser(customAdminUser)
          writeJSON('session', customAdminUser)
          return { ok: true, user: customAdminUser }
        }
      }

      const users = readJSON('users', [])
      const found = users.find((u) => u.email.toLowerCase() === trimmedEmail)
      if (!found || found.password !== password) {
        return {
          ok: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect email or password.' },
        }
      }

      const effectiveRole = found.role || 'customer'

      const authUser = {
        id: found.id,
        name: found.name,
        email: found.email,
        role: effectiveRole,
      }
      setUser(authUser)
      writeJSON('session', authUser)
      return { ok: true, user: authUser }
    },
    [syncProfile]
  )

  /**
   * Sign up with Email & Password
   */
  const signup = useCallback(
    async (name, email, password) => {
      const trimmedEmail = (email || '').trim().toLowerCase()
      const trimmedName = (name || '').trim()

      const validation = validateSignup({ name: trimmedName, email: trimmedEmail, password })
      if (!validation.valid) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Form validation failed', details: validation.errors },
        }
      }

      if (isSupabaseConfigured) {
        try {
          const { data, error } = await supabase.auth.signUp({
            email: trimmedEmail,
            password,
            options: {
              data: {
                full_name: trimmedName,
              },
            },
          })

          if (error) {
            // 429 Too Many Requests — rate limit
            if (error.status === 429 || error.message?.toLowerCase().includes('rate limit')) {
              return {
                ok: false,
                error: {
                  code: 'RATE_LIMITED',
                  message: 'Too many sign-up attempts. Please wait a few minutes and try again.',
                },
              }
            }
            return {
              ok: false,
              error: { code: 'AUTH_ERROR', message: error.message },
            }
          }

          if (data?.session && data?.user) {
            const profile = await syncProfile(data.user)
            return { ok: true, user: profile }
          }

          return {
            ok: true,
            message: 'Registration successful! Please check your email inbox to confirm your account before logging in.',
          }
        } catch (fetchErr) {
          // Network offline — fall through to local account creation
          console.warn('[signup] Supabase unreachable, using local fallback:', fetchErr.message)
        }
      }

      // Local fallback
      const users = readJSON('users', [])
      if (users.some((u) => u.email.toLowerCase() === trimmedEmail)) {
        return {
          ok: false,
          error: { code: 'EMAIL_TAKEN', message: 'An account with this email already exists.' },
        }
      }

      const newUserRecord = {
        id: 'usr_' + Date.now(),
        name: trimmedName,
        email: trimmedEmail,
        password,
        role: 'customer',
        createdAt: new Date().toISOString(),
      }

      writeJSON('users', [...users, newUserRecord])
      setUser(newUserRecord)
      writeJSON('session', newUserRecord)
      return { ok: true, user: newUserRecord }
    },
    [syncProfile]
  )


  /**
   * Fetch all custom admins from Supabase DB (profiles + admin_invitations).
   * Falls back to localStorage if Supabase is not configured or fetch fails.
   */
  const fetchAdminsFromDB = useCallback(async () => {
    if (!isSupabaseConfigured) return

    try {
      const { data: profileAdmins, error: profileError } = await supabase
        .from('profiles')
        .select('id, name, email, status, created_at')
        .eq('role', 'admin')

      if (profileError) {
        console.warn('[AuthContext] profiles fetch error:', profileError.message)
      }

      const { data: invitations, error: invError } = await supabase
        .from('admin_invitations')
        .select('id, name, email, status, created_at')
        .neq('status', 'revoked')

      if (invError) {
        console.warn('[AuthContext] admin_invitations fetch error:', invError.message)
      }

      const profileEmails = new Set((profileAdmins || []).map((p) => p.email.toLowerCase()))

      const profileRows = (profileAdmins || [])
        .filter((p) => !ADMIN_EMAILS.includes(p.email.toLowerCase()))
        .map((p) => ({
          id: p.id,
          name: p.name,
          email: p.email.toLowerCase(),
          role: 'admin',
          status: p.status || 'active',
          invitedAt: p.created_at,
        }))

      const inviteRows = (invitations || [])
        .filter(
          (inv) =>
            !profileEmails.has(inv.email.toLowerCase()) &&
            !ADMIN_EMAILS.includes(inv.email.toLowerCase())
        )
        .map((inv) => ({
          id: inv.id,
          name: inv.name,
          email: inv.email.toLowerCase(),
          role: 'admin',
          status: inv.status === 'invited' ? 'invited' : inv.status,
          invitedAt: inv.created_at,
        }))

      const merged = [...profileRows, ...inviteRows]

      if (profileAdmins !== null || invitations !== null) {
        writeJSON('custom_admins', merged)
        setRegisteredAdmins(merged)
      }
    } catch (err) {
      console.warn('[AuthContext] fetchAdminsFromDB error:', err)
    }
  }, [])

  /**
   * Feature: Invite a new administrator by email with secure setup link.
   * Uses invite_or_promote_admin RPC which atomically:
   *   - If the email already has a profiles row -> promotes directly to admin
   *   - Otherwise -> records a pending invitation in admin_invitations
   * Sends a branded email via /api/send-email (never signInWithOtp,
   * which would sign out the current admin's session).
   */
  const inviteAdmin = useCallback(
    async ({ name, email }) => {
      const trimmedEmail = (email || '').trim().toLowerCase()
      const trimmedName = (name || '').trim()

      if (!trimmedName || !trimmedEmail) {
        return { ok: false, error: { message: 'Admin name and email address are required.' } }
      }

      // Check duplicate against hardcoded admins
      if (ADMIN_EMAILS.includes(trimmedEmail)) {
        return { ok: false, error: { message: 'This email is already a system administrator.' } }
      }

      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vp-aquarium.vercel.app'
      const inviteLink = `${origin}/auth?setup=admin&email=${encodeURIComponent(trimmedEmail)}&name=${encodeURIComponent(trimmedName)}`

      let wasPromoted = false

      // 1. Call the SECURITY DEFINER RPC to record/promote in the DB
      if (isSupabaseConfigured) {
        try {
          const { data: rpcResult, error: rpcError } = await supabase.rpc('invite_or_promote_admin', {
            p_email: trimmedEmail,
            p_name: trimmedName,
          })

          if (rpcError) {
            console.error('[inviteAdmin] RPC error:', rpcError.message)
            return {
              ok: false,
              error: { message: rpcError.message || 'Failed to record admin invitation in database.' },
            }
          }

          wasPromoted = rpcResult?.promoted === true
        } catch (err) {
          console.error('[inviteAdmin] RPC exception:', err)
          return {
            ok: false,
            error: { message: 'Network error while recording invitation. Please try again.' },
          }
        }
      }

      const newAdminRecord = {
        id: 'admin_' + Date.now(),
        name: trimmedName,
        email: trimmedEmail,
        role: 'admin',
        status: wasPromoted ? 'active' : 'invited',
        invitedAt: new Date().toISOString(),
      }

      // Update local cache
      const current = readJSON('custom_admins', [])
      const updated = [
        newAdminRecord,
        ...current.filter(
          (a) => a.email.toLowerCase() !== trimmedEmail && !ADMIN_EMAILS.includes(a.email.toLowerCase())
        ),
      ]
      writeJSON('custom_admins', updated)
      setRegisteredAdmins(updated)

      // 2. Send invitation email via /api/send-email (does NOT affect current admin session)
      try {
        const emailHtml = `<!DOCTYPE html><html><head><meta charset="utf-8" /></head>
<body style="font-family:'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;margin:0;padding:24px;color:#0f172a;">
<div style="max-width:540px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 20px rgba(15,23,42,.06);border:1px solid #e2e8f0;">
<div style="background:linear-gradient(135deg,#0f172a,#0284c7);padding:32px 28px;text-align:center;">
<h1 style="color:#fff;margin:0;font-size:22px;font-weight:800;">VP Aquarium</h1>
<p style="color:rgba(255,255,255,.8);margin:8px 0 0;font-size:13px;">Store Administration Invitation</p></div>
<div style="padding:28px;">
<h2 style="color:#0f172a;margin-top:0;font-size:18px;">You've been invited as an Administrator</h2>
<p style="color:#475569;line-height:1.6;font-size:14px;">Hi <strong>${trimmedName}</strong>,<br/><br/>${wasPromoted
  ? 'Your account has been upgraded to <strong>Store Administrator</strong>. You can now access the admin portal by signing into VP Aquarium with your existing credentials.'
  : 'You have been invited to join <strong>VP Aquarium</strong> as a Store Administrator. Click the button below to set up your admin credentials and access the management portal.'
}</p>
<div style="text-align:center;margin:28px 0;">
<a href="${inviteLink}" style="display:inline-block;background:linear-gradient(135deg,#0284c7,#0369a1);color:#fff;text-decoration:none;padding:14px 36px;border-radius:10px;font-weight:700;font-size:15px;">${wasPromoted ? 'Open Admin Portal' : 'Set Up Your Admin Account'}</a></div>
<p style="color:#94a3b8;font-size:12px;margin-top:20px;text-align:center;">If you didn't expect this invitation, you can safely ignore this email.</p></div>
<div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 28px;text-align:center;font-size:11px;color:#94a3b8;">VP Aquarium — Healthy, Hand-Raised Aquatic Companions</div></div></body></html>`

        await fetch('/api/send-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: trimmedEmail,
            subject: wasPromoted
              ? "You're now an Administrator — VP Aquarium"
              : 'Admin Invitation — VP Aquarium',
            html: emailHtml,
          }),
        })
      } catch (emailErr) {
        console.warn('[inviteAdmin] Email dispatch warning:', emailErr)
        // Non-blocking: invitation is recorded in DB even if email fails
      }

      return {
        ok: true,
        admin: newAdminRecord,
        inviteLink,
        promoted: wasPromoted,
      }
    },
    []
  )

  /**
   * Feature: Complete admin invitation and configure password
   */
  const completeAdminSetup = useCallback(
    async ({ name, email, password }) => {
      const trimmedEmail = (email || '').trim().toLowerCase()
      const trimmedName = (name || '').trim()

      if (!password || password.length < 6) {
        return { ok: false, error: { message: 'Password must be at least 6 characters long.' } }
      }

      // Update in custom_admins
      const current = readJSON('custom_admins', [])
      const existing = current.find((a) => a.email.toLowerCase() === trimmedEmail)
      const updatedAdminRecord = {
        ...(existing || {}),
        id: existing?.id || 'admin_' + Date.now(),
        name: trimmedName || existing?.name || trimmedEmail.split('@')[0],
        email: trimmedEmail,
        password,
        role: 'admin',
        status: 'active',
        activatedAt: new Date().toISOString(),
      }

      const updated = [
        updatedAdminRecord,
        ...current.filter(
          (a) => a.email.toLowerCase() !== trimmedEmail && !ADMIN_EMAILS.includes(a.email.toLowerCase())
        ),
      ]
      writeJSON('custom_admins', updated)
      setRegisteredAdmins(updated)

      // Update Supabase Auth user and profiles table
      if (isSupabaseConfigured) {
        try {
          // The user already has a Supabase Auth session from clicking the magic link.
          // Update their password and metadata (no new signup needed).
          const { data: updatedAuthUser, error: updateErr } = await supabase.auth.updateUser({
            password,
            data: { full_name: updatedAdminRecord.name, role: 'admin' },
          })

          if (updateErr) {
            // If no active session (e.g. link expired), fall back to signUp
            await supabase.auth.signUp({
              email: trimmedEmail,
              password,
              options: { data: { full_name: updatedAdminRecord.name, role: 'admin' } },
            })
          }

          // Use SECURITY DEFINER RPC to claim invitation and promote to admin
          // This bypasses the RLS restriction that prevents customers from changing their own role
          try {
            const { data: claimResult, error: claimErr } = await supabase.rpc('check_and_claim_admin_invite')
            if (claimErr) {
              console.warn('[completeAdminSetup] claim RPC error:', claimErr.message)
            }
            if (!claimResult?.claimed) {
              // Fallback: try direct profile update (works if admin ran invite_or_promote_admin)
              const authUserId = updatedAuthUser?.user?.id
              if (authUserId) {
                await supabase.from('profiles').upsert({
                  id: authUserId,
                  name: updatedAdminRecord.name,
                  email: trimmedEmail,
                  role: 'admin',
                  status: 'active',
                }, { onConflict: 'id' })
              }
            }
          } catch (claimEx) {
            console.warn('[completeAdminSetup] claim exception:', claimEx)
          }

          // Mark invitation as active
          try {
            await supabase.from('admin_invitations')
              .update({ status: 'active' })
              .eq('email', trimmedEmail)
          } catch (_) {
            // Non-critical — the RPC already handles this
          }

          // Sign in with the new password to establish a fresh JWT session
          const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
            email: trimmedEmail,
            password,
          })

          if (signInData?.user) {
            const profile = await syncProfile(signInData.user)
            // Populate offline users cache with authenticated user ID and verified profile role
            const currentUsers = readJSON('users', [])
            const updatedUsers = [
              {
                id: signInData.user.id,
                name: updatedAdminRecord.name,
                email: trimmedEmail,
                password,
                role: profile?.role || 'customer',
              },
              ...currentUsers.filter((u) => u.email.toLowerCase() !== trimmedEmail),
            ]
            writeJSON('users', updatedUsers)
            return { ok: true, user: profile }
          }

          if (signInErr) {
            const msg = signInErr.message || ''
            const isNetworkFailure =
              signInErr.status === 0 ||
              msg.includes('Failed to fetch') ||
              msg.includes('NetworkError') ||
              msg.includes('ERR_NAME_NOT_RESOLVED') ||
              msg.includes('timeout')

            if (!isNetworkFailure) {
              return {
                ok: false,
                error: {
                  code: 'SETUP_AUTH_FAILED',
                  message: msg || 'Failed to authenticate newly configured administrator credentials.',
                },
              }
            }
          }
        } catch (e) {
          console.warn('[completeAdminSetup] Supabase update warning:', e)
          // Fallback: local custom_admins guarantees offline admin access
        }
      }

      // Keep local users store in sync for offline fallback login
      const currentUsers = readJSON('users', [])
      const updatedUsers = [
        {
          id: updatedAdminRecord.id,
          name: updatedAdminRecord.name,
          email: trimmedEmail,
          password,
          role: 'admin',
        },
        ...currentUsers.filter((u) => u.email.toLowerCase() !== trimmedEmail),
      ]
      writeJSON('users', updatedUsers)

      // Automatically authenticate as admin (local fallback)
      const adminSession = {
        id: updatedAdminRecord.id,
        name: updatedAdminRecord.name,
        email: updatedAdminRecord.email,
        role: 'admin',
        isCustomAdmin: true,
      }
      setUser(adminSession)
      writeJSON('session', adminSession)

      return { ok: true, user: adminSession }
    },
    [syncProfile]
  )

  /**
   * Backwards compatible addAdmin alias
   */
  const addAdmin = useCallback(
    async ({ name, email, password }) => {
      if (!password) {
        return inviteAdmin({ name, email })
      }
      const inv = await inviteAdmin({ name, email })
      if (!inv.ok) return inv
      return completeAdminSetup({ name, email, password })
    },
    [inviteAdmin, completeAdminSetup]
  )

  /**
   * Remove a custom admin
   */
  const removeAdmin = useCallback(async (email) => {
    const trimmed = (email || '').toLowerCase().trim()
    if (ADMIN_EMAILS.includes(trimmed)) {
      return { ok: false, error: { message: 'Root system admins cannot be removed.' } }
    }
    const current = readJSON('custom_admins', [])
    const next = current.filter((a) => a.email.toLowerCase() !== trimmed)
    writeJSON('custom_admins', next)
    setRegisteredAdmins(next)

    // Ensure local offline users store also reflects role revocation
    const currentUsers = readJSON('users', [])
    const updatedUsers = currentUsers.map((u) =>
      u.email.toLowerCase() === trimmed ? { ...u, role: 'customer' } : u
    )
    writeJSON('users', updatedUsers)

    if (isSupabaseConfigured) {
      try {
        await supabase.from('profiles').update({ role: 'customer' }).eq('email', trimmed)
        await supabase.from('admin_invitations').update({ status: 'revoked' }).eq('email', trimmed)
      } catch (err) {
        console.warn('[removeAdmin] DB update warning:', err)
      }
    }

    return { ok: true }
  }, [])

  /**
   * Sign in with Google (OAuth)
   */
  const signInWithGoogle = useCallback(async () => {
    if (!isSupabaseConfigured) {
      return {
        ok: false,
        error: {
          code: 'NOT_CONFIGURED',
          message: 'Supabase is not configured yet. Please configure VITE_SUPABASE_URL.',
        },
      }
    }

    try {
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/products`,
        },
      })

      if (error) {
        return {
          ok: false,
          error: {
            code: error.code || 'OAUTH_ERROR',
            message: error.message.includes('not enabled')
              ? 'Google Sign-In is not enabled in your Supabase Dashboard yet. Please enable the Google provider in Supabase Authentication -> Providers.'
              : error.message,
          },
        }
      }
      return { ok: true, data }
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'OAUTH_EXCEPTION',
          message: err.message || 'Failed to initiate Google OAuth.',
        },
      }
    }
  }, [])

  /**
   * Log out
   */
  const logout = useCallback(async () => {
    if (isSupabaseConfigured) {
      try {
        await supabase.auth.signOut()
      } catch (err) {
        console.warn('[AuthContext] Sign out warning:', err)
      }
    }
    setUser(null)
    removeKey('session')
  }, [])

  /**
   * Update User Profile (persists delivery address, phone, and name to Supabase & local storage)
   */
  const updateUserProfile = useCallback(
    async (fields) => {
      if (!user) return { ok: false, error: 'No authenticated user' }

      const updated = {
        ...user,
        ...fields,
      }
      setUser(updated)
      writeJSON('session', updated)

      if (isSupabaseConfigured && user.id) {
        try {
          const updatePayload = {
            updated_at: new Date().toISOString(),
          }
          if (fields.name) updatePayload.name = fields.name
          if (fields.phone) updatePayload.phone = fields.phone
          if (fields.street) updatePayload.street = fields.street
          if (fields.city) updatePayload.city = fields.city
          if (fields.postalCode) updatePayload.postal_code = fields.postalCode

          await supabase.from('profiles').update(updatePayload).eq('id', user.id)
        } catch (e) {
          console.warn('[updateUserProfile] DB update warning:', e)
        }
      }

      return { ok: true, user: updated }
    },
    [user]
  )

  const value = useMemo(
    () => ({
      user,
      loading,
      isAuthenticated,
      isAdmin,
      login,
      signup,
      signInWithGoogle,
      logout,
      updateUserProfile,
      inviteAdmin,
      completeAdminSetup,
      addAdmin,
      removeAdmin,
      registeredAdmins,
      fetchAdminsFromDB,
    }),
    [
      user,
      loading,
      isAuthenticated,
      isAdmin,
      login,
      signup,
      signInWithGoogle,
      logout,
      updateUserProfile,
      inviteAdmin,
      completeAdminSetup,
      addAdmin,
      removeAdmin,
      registeredAdmins,
      fetchAdminsFromDB,
    ]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider')
  return ctx
}
