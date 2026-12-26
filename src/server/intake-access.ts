import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { projects, users } from "./db/schema.js";
import type { IntakeAccess } from "../knowledge/intake-settings.js";

function principal(actor: number) {
  return db.select({ admin:users.isAdmin,status:users.accountStatus }).from(users).where(eq(users.id,actor)).get();
}

export const intakeAccess: IntakeAccess = {
  isAdmin(actor) {
    const user = principal(actor);
    return user?.status === "active" && !!user.admin;
  },
  canRead(actor,project) {
    const user = principal(actor);
    if (user?.status !== "active" || !/^[1-9]\d*$/.test(project)) return false;
    const row = db.select({ owner:projects.userId }).from(projects).where(eq(projects.id,Number(project))).get();
    return !!row && (!!user.admin || row.owner === actor);
  },
};
