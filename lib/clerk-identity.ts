import { currentUser } from "@clerk/nextjs/server";

export interface ClerkIdentity {
  userId: string;
  email: string | null;
  emails: string[];
  name: string | null;
  imageUrl: string;
}

// currentUser() is a network request to Clerk, so its result is reused briefly.
// This also bounds how long a removed email address still grants access.
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 1000;

const cache = new Map<string, { expiresAt: number; identity: Promise<ClerkIdentity> }>();

async function fetchIdentity(userId: string): Promise<ClerkIdentity> {
  const user = await currentUser();
  if (!user) throw new Error("Clerk returned no user for the current session");

  const primaryEmail =
    user.emailAddresses?.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ||
    user.emailAddresses?.[0]?.emailAddress ||
    null;

  return {
    userId,
    email: primaryEmail,
    emails:
      user.emailAddresses?.map((e) => e.emailAddress.toLowerCase().trim()).filter(Boolean) || [],
    name:
      user.fullName ||
      [user.firstName, user.lastName].filter(Boolean).join(" ") ||
      primaryEmail?.split("@")[0] ||
      null,
    imageUrl: user.imageUrl || "",
  };
}

/**
 * Identity of the signed-in user. `userId` must come from `auth()` in the same
 * request. Throws if Clerk cannot be reached; failures are not cached.
 */
export function loadClerkIdentity(userId: string): Promise<ClerkIdentity> {
  const cached = cache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.identity;

  const identity = fetchIdentity(userId);
  cache.delete(userId);
  cache.set(userId, { expiresAt: Date.now() + CACHE_TTL_MS, identity });

  // Maps keep insertion order, so the first key is the oldest entry
  if (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value!);
  }

  identity.catch(() => {
    if (cache.get(userId)?.identity === identity) cache.delete(userId);
  });

  return identity;
}
