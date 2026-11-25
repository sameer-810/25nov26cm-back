const crypto = require("crypto");
const User = require("./models/User");

/**
 * Ensures the superadmin account exists and matches .env. Runs on every boot.
 *
 * - SEED_SUPERADMIN_USERNAME / SEED_SUPERADMIN_PASSWORD set: the account is
 *   created if missing, and its password is updated whenever the env value
 *   changes, so .env is the source of truth for the superadmin login.
 * - No env password: an account is created only if none exists, with a random
 *   password printed once to the log and flagged mustChangePassword.
 * No demo organizations or users are created.
 */
async function seedDatabase() {
  try {
    const username = (process.env.SEED_SUPERADMIN_USERNAME || "superadmin").toLowerCase();
    const email = process.env.SEED_SUPERADMIN_EMAIL || "superadmin@platform.com";
    const envPassword = process.env.SEED_SUPERADMIN_PASSWORD;

    const existing = await User.findOne({ role: "superadmin", username }).select("+password");
    if (existing) {
      if (envPassword && !(await existing.comparePassword(envPassword))) {
        existing.password = envPassword;
        existing.mustChangePassword = false;
        await existing.save();
        console.log(`[seed] Superadmin "${username}" password updated from .env`);
      } else {
        console.log("[seed] Superadmin already present — skipping seed");
      }
      return;
    }

    const otherSuperadmin = await User.findOne({ role: "superadmin" }).select("username");
    if (otherSuperadmin && !envPassword) {
      console.log(`[seed] Superadmin "${otherSuperadmin.username}" already present — skipping seed`);
      return;
    }

    const password = envPassword || crypto.randomBytes(12).toString("base64url");
    await User.create({
      username,
      email,
      password,
      firstName: "Super",
      lastName: "Admin",
      role: "superadmin",
      mustChangePassword: !envPassword,
    });

    console.log(`[seed] Superadmin account created: username "${username}"`);
    if (envPassword) {
      console.log("[seed]   password: (from SEED_SUPERADMIN_PASSWORD env)");
    } else {
      console.log(`[seed]   temporary password: ${password}`);
      console.log("[seed]   (randomly generated — you must change it on first login)");
    }
  } catch (error) {
    console.error("[seed] Seed error:", error);
  }
}

module.exports = { seedDatabase };
