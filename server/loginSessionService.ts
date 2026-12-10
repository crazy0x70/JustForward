import * as db from "./db";
import { withKeyedTaskLock } from "./keyedTaskLock";
import {
  encodeSessionLease,
  getSessionKindField,
  type SessionKind,
} from "./session";
import { createAuthSession, revokeAuthSession, revokeOtherUserAuthSessions } from "./repositories/sessionRepository";

type CreateLoginSessionInput = {
  userId: number;
  sid: string;
  kind: SessionKind;
  expiresAt: Date;
};

const ALL_SESSION_KINDS: readonly SessionKind[] = ["browser", "mobile", "telegram"];

export async function createLoginAuthSession(input: CreateLoginSessionInput) {
  await withKeyedTaskLock(`auth-session-lease:${input.userId}`, async () => {
    const user = await db.getUserById(input.userId);
    if (!user) throw new Error("Login user no longer exists");

    await createAuthSession(input);
    try {
      // Publish the new winner first. Even if cleanup of older rows fails, no
      // previous session of this account can reclaim the single-device lease.
      await db.setUserSessionToken(
        input.userId,
        input.kind,
        encodeSessionLease(input.sid),
        { touchUserUpdatedAt: false },
      );

      for (const kind of ALL_SESSION_KINDS) {
        if (kind !== input.kind && (user as any)[getSessionKindField(kind)]) {
          await db.setUserSessionToken(input.userId, kind, null, { touchUserUpdatedAt: false });
        }
      }

      await revokeOtherUserAuthSessions(input.userId, input.sid, "replaced_by_login").catch((error) => {
        console.warn(
          `[Auth] replaced session cleanup failed userId=${input.userId} kind=${input.kind}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } catch (error) {
      await revokeAuthSession(input.userId, input.sid, input.kind, "login_activation_failed").catch(() => undefined);
      throw error;
    }
  });
}
