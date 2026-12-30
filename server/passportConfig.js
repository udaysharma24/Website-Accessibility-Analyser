import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth2";
import pool from "./db.js";
import { getGoogleIdentity } from "./accountService.js";

passport.serializeUser((user, done) => {
  const internalId = String(user?.id ?? "");
  if (!/^[1-9]\d*$/.test(internalId)) {
    return done(new Error("Cannot serialize an invalid internal user identity."));
  }
  return done(null, internalId);
});

passport.deserializeUser(async (internalId, done) => {
  if (typeof internalId !== "string" || !/^[1-9]\d*$/.test(internalId)) {
    return done(null, false);
  }
  try {
    const result = await pool.query(
      `SELECT id, username, email, google_id, verified, role
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [internalId]
    );
    return done(null, result.rows[0] || false);
  } catch (error) {
    return done(error);
  }
});

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  const isProduction = process.env.NODE_ENV === "production";
  const backendUrl = (process.env.BACKEND_URL ||
    (isProduction ? "https://intelliaccess.onrender.com" : `http://localhost:${process.env.PORT || 3001}`))
    .replace(/\/+$/, "");

  passport.use(
    new GoogleStrategy(
      {
        clientID: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        callbackURL: process.env.GOOGLE_CALLBACK_URL || `${backendUrl}/auth/callback/google`,
      },
      (accessToken, refreshToken, profile, done) => {
        try {
          return done(null, getGoogleIdentity(profile));
        } catch (error) {
          return done(error);
        }
      }
    )
  );
} else {
  console.warn("Google OAuth is disabled because its client credentials are not configured.");
}
