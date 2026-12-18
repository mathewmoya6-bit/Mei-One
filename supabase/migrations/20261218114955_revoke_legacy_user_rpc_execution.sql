-- Disable legacy SECURITY DEFINER user-management RPCs.
-- The current MEI One frontend uses Supabase Auth and the profiles/admin_users
-- tables; the legacy public.users table is absent. These RPCs accepted arbitrary
-- user IDs and/or roles and must not remain callable by public client roles.

REVOKE EXECUTE ON FUNCTION public.change_user_password(uuid, character varying, character varying) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.delete_user(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_user_by_id(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_user_stats(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.login_user(character varying, character varying) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.register_user(character varying, character varying, character varying, character varying, character varying, character varying) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.save_user_settings(uuid, json) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_user_profile(uuid, character varying, character varying, character varying) FROM PUBLIC, anon, authenticated;
