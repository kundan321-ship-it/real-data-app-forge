import type { User } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { getOrCreateGuestUser, type GuestSessionAuth } from "@/lib/guest-session";

const guestUser = { id: "private-guest-user" } as User;

describe("private guest sessions", () => {
  it("creates a guest identity with the profile name expected by the signup trigger", async () => {
    const signInAnonymously = vi.fn().mockResolvedValue({ data: { user: guestUser }, error: null });
    const auth = {
      getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
      getUser: vi.fn(),
      signInAnonymously,
    } as unknown as GuestSessionAuth;

    await expect(getOrCreateGuestUser(auth)).resolves.toBe(guestUser);
    expect(signInAnonymously).toHaveBeenCalledWith({
      options: { data: { display_name: "Guest" } },
    });
  });

  it("reuses an existing validated browser session instead of creating another account", async () => {
    const getUser = vi.fn().mockResolvedValue({ data: { user: guestUser }, error: null });
    const signInAnonymously = vi.fn();
    const auth = {
      getSession: vi.fn().mockResolvedValue({ data: { session: { user: guestUser } }, error: null }),
      getUser,
      signInAnonymously,
    } as unknown as GuestSessionAuth;

    await expect(getOrCreateGuestUser(auth)).resolves.toBe(guestUser);
    expect(getUser).toHaveBeenCalledTimes(1);
    expect(signInAnonymously).not.toHaveBeenCalled();
  });
});