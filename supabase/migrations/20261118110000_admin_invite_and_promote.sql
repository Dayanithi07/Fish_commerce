-- ==============================================================================
-- Migration: Admin Invitation, Promotion & Verification Flow
-- Run this in Supabase Dashboard → SQL Editor
-- ==============================================================================

-- 1. Allow admins to update any user's profile (e.g. promoting customer to admin)
DROP POLICY IF EXISTS "Admins can update any profile" ON public.profiles;
CREATE POLICY "Admins can update any profile"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 2. Stored Procedure: Invite or Directly Promote an Administrator (Atomic)
CREATE OR REPLACE FUNCTION public.invite_or_promote_admin(
  p_email TEXT,
  p_name  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trimmed_email TEXT;
  v_trimmed_name  TEXT;
  v_existing_id   UUID;
  v_current_role  TEXT;
BEGIN
  -- Verify caller is an active store administrator
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Only store administrators can invite or promote admins.';
  END IF;

  v_trimmed_email := lower(trim(p_email));
  v_trimmed_name  := trim(COALESCE(p_name, ''));

  IF v_trimmed_email = '' THEN
    RAISE EXCEPTION 'A valid email address is required.';
  END IF;

  -- 1. Check if user already exists in profiles
  SELECT id, role INTO v_existing_id, v_current_role
  FROM public.profiles
  WHERE lower(email) = v_trimmed_email
  LIMIT 1;

  IF FOUND THEN
    -- User already has an account! Promote directly to admin
    UPDATE public.profiles
    SET role = 'admin',
        status = 'active',
        name = CASE WHEN v_trimmed_name <> '' THEN v_trimmed_name ELSE name END,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_existing_id;

    -- Record/update in admin_invitations as 'active'
    INSERT INTO public.admin_invitations (name, email, status, updated_at)
    VALUES (
      CASE WHEN v_trimmed_name <> '' THEN v_trimmed_name ELSE 'Admin' END,
      v_trimmed_email,
      'active',
      timezone('utc'::text, now())
    )
    ON CONFLICT (email) DO UPDATE
      SET name = EXCLUDED.name,
          status = 'active',
          updated_at = timezone('utc'::text, now());

    RETURN jsonb_build_object(
      'success', true,
      'promoted', true,
      'email', v_trimmed_email,
      'message', 'User account found. Directly promoted to Administrator with immediate access.'
    );
  ELSE
    -- User does not have an account yet. Record as pending invitation
    INSERT INTO public.admin_invitations (name, email, status, updated_at)
    VALUES (
      CASE WHEN v_trimmed_name <> '' THEN v_trimmed_name ELSE 'Admin Invitee' END,
      v_trimmed_email,
      'invited',
      timezone('utc'::text, now())
    )
    ON CONFLICT (email) DO UPDATE
      SET name = EXCLUDED.name,
          status = 'invited',
          updated_at = timezone('utc'::text, now());

    RETURN jsonb_build_object(
      'success', true,
      'promoted', false,
      'email', v_trimmed_email,
      'message', 'Invitation recorded. Share the setup link with the new administrator.'
    );
  END IF;
END;
$$;

-- 3. Stored Procedure: Auto-upgrade on login if user has a pending invitation
CREATE OR REPLACE FUNCTION public.check_and_claim_admin_invite()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_email TEXT;
  v_invitation RECORD;
BEGIN
  v_user_email := lower(trim(auth.jwt()->>'email'));

  IF v_user_email IS NULL OR v_user_email = '' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'No authenticated email');
  END IF;

  -- Look for an invitation matching the authenticated user's email
  SELECT * INTO v_invitation
  FROM public.admin_invitations
  WHERE lower(email) = v_user_email
    AND status IN ('invited', 'active')
  LIMIT 1;

  IF FOUND THEN
    -- Ensure profile has role = 'admin'
    UPDATE public.profiles
    SET role = 'admin',
        status = 'active',
        updated_at = timezone('utc'::text, now())
    WHERE id = auth.uid();

    -- Ensure invitation is marked active
    UPDATE public.admin_invitations
    SET status = 'active',
        updated_at = timezone('utc'::text, now())
    WHERE lower(email) = v_user_email;

    RETURN jsonb_build_object('claimed', true, 'role', 'admin');
  END IF;

  RETURN jsonb_build_object('claimed', false);
END;
$$;

-- Grant execution to authenticated users
GRANT EXECUTE ON FUNCTION public.invite_or_promote_admin(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_claim_admin_invite() TO authenticated;
