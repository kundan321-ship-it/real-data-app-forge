import type { SupabaseClient, User } from "@supabase/supabase-js";

export type GuestSessionAuth = Pick<
  SupabaseClient["auth"],
  "getSession" | "getUser" | "signInAnonymously"
>;

export async function getOrCreateGuestUser(auth: GuestSessionAuth): Promise<User> {
  const { data: sessionData, error: sessionError } = await auth.getSession();
  if (sessionError) throw sessionError;

  if (sessionData.session) {
    const { data, error } = await auth.getUser();
    if (error || !data.user) throw error ?? new Error("Guest session is unavailable.");
    return data.user;
  }

  const { data, error } = await auth.signInAnonymously({
    options: { data: { display_name: "Guest" } },
  });
  if (error || !data.user) throw error ?? new Error("Guest session could not be created.");
  return data.user;
}